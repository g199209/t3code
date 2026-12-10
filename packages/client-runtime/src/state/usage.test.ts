import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSetupError,
  UsageDay,
  USAGE_CONTRACT_VERSION,
  UsageLimitSourceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageModelFilter,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import {
  type DeduplicatedLimitsPresentation,
  environmentIdsKey,
  planDeduplicatedUsageLimitsRefresh,
  refreshDeduplicatedUsageLimits,
  refreshUsage,
  refreshUsageLimits,
  resetCreditFailureText,
  resetDeduplicatedUsageLimitsRefreshStateForTests,
} from "./usage.ts";

const input = {
  sinceDay: UsageDay.make("2026-09-05"),
  untilDay: UsageDay.make("2026-09-05"),
  timeZone: "UTC",
};
const pricing = { status: "fresh" as const, source: "test", fetchedAt: null, knownModels: 1 };
const summary: UsageSummary = {
  ...input,
  contractVersion: USAGE_CONTRACT_VERSION,
  readAt: "2026-09-05T12:00:00Z",
  buckets: [],
  sources: [],
  pricing,
  scanDurationMs: 1,
};
const registries: AtomRegistry.AtomRegistry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose();
});

function harness(ids = ["a"], modelFilters: Record<string, UsageModelFilter> = {}) {
  const registry = AtomRegistry.make();
  registries.push(registry);
  const environments = ids.map((id) => {
    const environmentId = EnvironmentId.make(id);
    const rates = Promise.withResolvers<
      AsyncResult.Success<typeof pricing> | AsyncResult.Failure<never, Error>
    >();
    const scan = Promise.withResolvers<UsageSummary>();
    const scanStarted = Promise.withResolvers<void>();
    const presentation = Atom.make({
      connection: { phase: "connected" },
    } as EnvironmentPresentation | null);
    const query = Atom.make(
      Effect.promise(() => {
        scanStarted.resolve();
        return scan.promise;
      }),
    );
    return { environmentId, rates, scan, scanStarted, presentation, query };
  });
  function get(environmentId: EnvironmentId) {
    const environment = environments.find((entry) => entry.environmentId === environmentId);
    if (!environment) throw new Error(`Unknown environment: ${environmentId}`);
    return environment;
  }
  const requested: { environmentId: EnvironmentId; input: UsageSummaryInput }[] = [];
  const options = {
    registry,
    environmentIds: environments.map((entry) => entry.environmentId),
    input,
    server: {
      usageSummary: (target: { environmentId: EnvironmentId; input: UsageSummaryInput }) => {
        requested.push(target);
        return get(target.environmentId).query;
      },
      usageModelFilterAtom: (environmentId: EnvironmentId) =>
        Atom.make<UsageModelFilter | undefined>(modelFilters[environmentId]),
      refreshUsageRates: {
        label: "test:rates",
        requiredScopes: () => [],
        permissionAtom: () => Atom.make(true),
        run: (
          _registry: AtomRegistry.AtomRegistry,
          { environmentId }: { environmentId: EnvironmentId },
        ) =>
          Effect.promise(() => get(environmentId).rates.promise).pipe(
            Effect.flatMap((result) =>
              AsyncResult.isSuccess(result)
                ? Effect.succeed(result.value)
                : Effect.failCause(result.cause),
            ),
          ),
      },
    },
    presentations: {
      presentationAtom: (environmentId: EnvironmentId) => get(environmentId).presentation,
    },
  } satisfies Parameters<typeof refreshUsage>[0];
  return { registry, environments, requested, refresh: () => refreshUsage(options) };
}

describe("manual usage refresh", () => {
  it.each(["success", "failure"])("waits for the rescan after a pricing %s", async (result) => {
    const {
      environments: [environment],
      refresh,
    } = harness();
    const entry = environment!;
    let finished = false;
    const refreshing = refresh().then(() => {
      finished = true;
    });
    expect(finished).toBe(false);
    entry.rates.resolve(
      result === "success"
        ? AsyncResult.success(pricing)
        : AsyncResult.fail(new Error("Pricing offline")),
    );
    await entry.scanStarted.promise;
    expect(finished).toBe(false);
    entry.scan.resolve(summary);
    await refreshing;
    expect(finished).toBe(true);
  });

  it("rescans each environment with its own configured model filter", async () => {
    const modelFilter = { include: [{ provider: "claude" as const, model: "orbit-1" }] };
    const { environments, requested, refresh } = harness(["filtered", "plain"], {
      filtered: modelFilter,
    });
    const refreshing = refresh();
    for (const entry of environments) {
      entry.rates.resolve(AsyncResult.success(pricing));
      entry.scan.resolve(summary);
    }
    await refreshing;
    expect(requested).toEqual([
      { environmentId: "filtered", input: { ...input, modelFilter } },
      { environmentId: "plain", input },
    ]);
  });

  it("settles when an environment disconnects during the rescan", async () => {
    const {
      registry,
      environments: [environment],
      refresh,
    } = harness();
    const entry = environment!;
    const refreshing = refresh();
    entry.rates.resolve(AsyncResult.success(pricing));
    await entry.scanStarted.promise;
    registry.set(entry.presentation, null);
    await refreshing;
  });

  it("waits for healthy environments without waiting for a recovering environment", async () => {
    const { registry, environments, refresh } = harness(["healthy", "recovering"]);
    const [healthy, recovering] = environments;
    registry.set(recovering!.presentation, null);
    let finished = false;
    const refreshing = refresh().then(() => {
      finished = true;
    });
    for (const entry of environments) entry.rates.resolve(AsyncResult.success(pricing));
    await healthy!.scanStarted.promise;
    expect(finished).toBe(false);
    healthy!.scan.resolve(summary);
    await refreshing;
    expect(finished).toBe(true);
  });

  it("replaces a scan that started before pricing was refreshed", async () => {
    const {
      registry,
      environments: [environment],
      refresh,
    } = harness();
    const entry = environment!;
    let reads = 0;
    const rescanned = Promise.withResolvers<void>();
    const query = Atom.make(
      Effect.promise(() => {
        reads += 1;
        if (reads > 1) {
          rescanned.resolve();
          return Promise.resolve(summary);
        }
        return new Promise<UsageSummary>(() => {});
      }),
    );
    entry.query = query;
    const unmount = registry.mount(query);
    expect(reads).toBe(1);
    const refreshing = refresh();
    entry.rates.resolve(AsyncResult.success(pricing));
    await rescanned.promise;
    await refreshing;
    expect(reads).toBe(2);
    unmount();
  });
});

it("keeps an environment id containing a comma apart from two environments", () => {
  expect(environmentIdsKey([EnvironmentId.make("a,b")])).not.toBe(
    environmentIdsKey([EnvironmentId.make("b"), EnvironmentId.make("a")]),
  );
});

describe("limits refresh cooldown", () => {
  it("queues one manual refresh behind an automatic check already in flight", async () => {
    const id = EnvironmentId.make("limits-in-flight");
    const oldCheck = Promise.withResolvers<string>();
    const first = refreshUsageLimits(id, () => oldCheck.promise, true);
    const newCheck = vi.fn(async () => "new limits");
    const manual = refreshUsageLimits(id, newCheck);
    const duplicateManual = refreshUsageLimits(id, newCheck);
    expect(await refreshUsageLimits(id, newCheck, true)).toBeUndefined();
    expect(newCheck).not.toHaveBeenCalled();
    oldCheck.resolve("old limits");
    expect(await first).toBe("old limits");
    expect(await manual).toBe("new limits");
    expect(await duplicateManual).toBe("new limits");
    expect(newCheck).toHaveBeenCalledOnce();
  });
});

describe("reset credit failure text", () => {
  it("shows the server's reason, falling back only when there is none", () => {
    const refused = new ProviderSetupError({
      instanceId: ProviderInstanceId.make("claude"),
      operation: "consume-reset-credit",
      detail: "This provider is disabled.",
    });
    expect(resetCreditFailureText(AsyncResult.failure(Cause.fail(refused)))).toBe(
      "This provider is disabled.",
    );
    expect(resetCreditFailureText(AsyncResult.failure(Cause.die("Socket closed")))).toBe(
      "Socket closed",
    );
    for (const cause of [Cause.fail({}), Cause.interrupt()]) {
      expect(resetCreditFailureText(AsyncResult.failure(cause))).toBe(
        "Could not use the reset credit.",
      );
    }
  });
});

describe("deduplicated usage limits refresh", () => {
  beforeEach(() => {
    resetDeduplicatedUsageLimitsRefreshStateForTests();
  });
  afterEach(() => {
    resetDeduplicatedUsageLimitsRefreshStateForTests();
  });

  function makeLimitsProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
    return {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-09-05T12:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
      ...overrides,
    };
  }

  function makeValidLimits(checkedAt = "2026-09-05T12:05:00.000Z"): ServerProviderUsageLimits {
    return {
      checkedAt,
      windows: [
        {
          id: "session",
          kind: "session",
          label: "Session",
          usedPercent: 25,
          windowDurationMins: 300,
          resetsAt: "2026-09-05T17:00:00.000Z",
        },
      ],
    };
  }

  function makePresentation(
    options: {
      readonly os?: string;
      readonly targetTag?: string;
      readonly label?: string;
      readonly providers?: readonly ServerProvider[];
      readonly usageLimitSources?: NonNullable<
        DeduplicatedLimitsPresentation["serverConfig"]
      >["usageLimitSources"];
    } = {},
  ): DeduplicatedLimitsPresentation {
    return {
      entry: {
        target: {
          _tag: options.targetTag ?? "RemoteConnectionTarget",
          label: options.label ?? "Remote",
        },
      },
      connection: { phase: "connected" },
      serverConfig: {
        environment: { platform: { os: options.os ?? "linux" } },
        providers: options.providers ?? [],
        ...(options.usageLimitSources ? { usageLimitSources: options.usageLimitSources } : {}),
      },
    };
  }

  it("deduplicates Antigravity email and OpenCode Go monthly accounts and ranks non-Windows + primaryLocal first", () => {
    const winEnv = EnvironmentId.make("env-win");
    const linuxRemoteEnv = EnvironmentId.make("env-linux-remote");
    const linuxPrimaryEnv = EnvironmentId.make("env-linux-primary");

    const agyWin = makeLimitsProvider({
      instanceId: ProviderInstanceId.make("agy-main"),
      driver: ProviderDriverKind.make("antigravity"),
      auth: { status: "authenticated", email: "Alice@Example.com" },
    });
    const agyLinuxRemote = makeLimitsProvider({
      instanceId: ProviderInstanceId.make("agy-remote"),
      driver: ProviderDriverKind.make("antigravity"),
      auth: { status: "authenticated", email: "alice@example.com" },
    });
    const agyLinuxPrimary = makeLimitsProvider({
      instanceId: ProviderInstanceId.make("agy-primary"),
      driver: ProviderDriverKind.make("antigravity"),
      auth: { status: "authenticated", email: "alice@example.com" },
    });
    const goWin = makeLimitsProvider({
      instanceId: ProviderInstanceId.make("opencode-go"),
      driver: ProviderDriverKind.make("opencode"),
      usageLimits: {
        checkedAt: "2026-09-05T11:00:00.000Z",
        credentialFingerprint: "go-monthly:2027-01-09T09:42:49.000Z",
        windows: [],
      },
    });
    const goLinuxRemote = makeLimitsProvider({
      instanceId: ProviderInstanceId.make("opencode-go-peer"),
      driver: ProviderDriverKind.make("opencode"),
      usageLimits: {
        checkedAt: "2026-09-05T11:00:00.000Z",
        credentialFingerprint: "go-monthly:2027-01-09T09:42:49.000Z",
        windows: [],
      },
    });

    const presentations = new Map<EnvironmentId, DeduplicatedLimitsPresentation>([
      [
        winEnv,
        makePresentation({
          os: "windows",
          targetTag: "PrimaryConnectionTarget",
          label: "Windows",
          providers: [agyWin, goWin],
        }),
      ],
      [
        linuxRemoteEnv,
        makePresentation({
          os: "linux",
          targetTag: "RemoteConnectionTarget",
          label: "WSL",
          providers: [agyLinuxRemote, goLinuxRemote],
        }),
      ],
      [
        linuxPrimaryEnv,
        makePresentation({
          os: "linux",
          targetTag: "PrimaryConnectionTarget",
          label: "Linux",
          providers: [agyLinuxPrimary],
        }),
      ],
    ]);

    const plan = planDeduplicatedUsageLimitsRefresh({
      presentations,
      selectedEnvironmentIds: null,
    });
    expect(plan.groups).toHaveLength(2);
    const agyGroup = plan.groups.find((group) =>
      group.candidates.some((candidate) => candidate.provider.driver === "antigravity"),
    );
    expect(agyGroup?.candidates.map((candidate) => candidate.environmentId)).toEqual([
      linuxPrimaryEnv,
      linuxRemoteEnv,
      winEnv,
    ]);
    const goGroup = plan.groups.find((group) =>
      group.candidates.some((candidate) => candidate.provider.driver === "opencode"),
    );
    expect(goGroup?.candidates.map((candidate) => candidate.environmentId)).toEqual([
      linuxRemoteEnv,
      winEnv,
    ]);
  });

  it("handles automatic cooldown and chains manual refresh behind in-flight automatic pass", async () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const sharedInstA = ProviderInstanceId.make("agy-a");
    const sharedInstB = ProviderInstanceId.make("agy-b");

    const presentations = new Map<EnvironmentId, DeduplicatedLimitsPresentation>([
      [
        envA,
        makePresentation({
          os: "linux",
          providers: [
            makeLimitsProvider({
              instanceId: sharedInstA,
              driver: ProviderDriverKind.make("antigravity"),
              auth: { status: "authenticated", email: "user@example.com" },
            }),
          ],
        }),
      ],
      [
        envB,
        makePresentation({
          os: "windows",
          providers: [
            makeLimitsProvider({
              instanceId: sharedInstB,
              driver: ProviderDriverKind.make("antigravity"),
              auth: { status: "authenticated", email: "user@example.com" },
            }),
          ],
        }),
      ],
    ]);

    let clock = 1_000;
    const autoGate = Promise.withResolvers<void>();
    const calls: Array<{ readonly env: EnvironmentId; readonly manual?: true }> = [];

    const firstAuto = refreshDeduplicatedUsageLimits({
      getPresentations: () => presentations,
      selectedEnvironmentIds: null,
      automatic: true,
      now: () => clock,
      refreshProviders: async (environmentId, payload) => {
        calls.push({
          env: environmentId,
          ...(payload.refreshManualUsageLimits ? { manual: true } : {}),
        });
        if (calls.length === 1) {
          await autoGate.promise;
        }
        return {
          providers: [],
          refreshedUsageLimits: [{ instanceId: sharedInstA, usageLimits: makeValidLimits() }],
        };
      },
      syncUsageLimits: async () => undefined,
    });

    // While automatic is in-flight, another automatic call is skipped and a manual call waits.
    await refreshDeduplicatedUsageLimits({
      getPresentations: () => presentations,
      selectedEnvironmentIds: null,
      automatic: true,
      now: () => clock,
      refreshProviders: async () => {
        throw new Error("should not run");
      },
      syncUsageLimits: async () => undefined,
    });

    let manualStarted = false;
    const manualPass = refreshDeduplicatedUsageLimits({
      getPresentations: () => presentations,
      selectedEnvironmentIds: null,
      automatic: false,
      now: () => clock,
      refreshProviders: async (environmentId, payload) => {
        manualStarted = true;
        calls.push({
          env: environmentId,
          ...(payload.refreshManualUsageLimits ? { manual: true } : {}),
        });
        return {
          providers: [],
          refreshedUsageLimits: [{ instanceId: sharedInstA, usageLimits: makeValidLimits() }],
        };
      },
      syncUsageLimits: async () => undefined,
    });

    await Promise.resolve();
    expect(manualStarted).toBe(false);
    autoGate.resolve();
    await Promise.all([firstAuto, manualPass]);

    expect(calls).toEqual([{ env: envA }, { env: envA, manual: true }]);

    // Subsequent automatic pass within 5-min cooldown is skipped; past cooldown runs again.
    clock += 60_000;
    await refreshDeduplicatedUsageLimits({
      getPresentations: () => presentations,
      selectedEnvironmentIds: null,
      automatic: true,
      now: () => clock,
      refreshProviders: async () => {
        throw new Error("should still be in cooldown");
      },
      syncUsageLimits: async () => undefined,
    });

    clock += 5 * 60_000;
    await refreshDeduplicatedUsageLimits({
      getPresentations: () => presentations,
      selectedEnvironmentIds: null,
      automatic: true,
      now: () => clock,
      refreshProviders: async (environmentId) => {
        calls.push({ env: environmentId });
        return {
          providers: [],
          refreshedUsageLimits: [{ instanceId: sharedInstA, usageLimits: makeValidLimits() }],
        };
      },
      syncUsageLimits: async () => undefined,
    });
    expect(calls).toHaveLength(3);
  });

  it("falls back across RPC errors, rejections, probeFailed, and manual undefined, demoting failed candidates", async () => {
    const envLinux = EnvironmentId.make("env-linux");
    const envWin = EnvironmentId.make("env-win");
    const instA = ProviderInstanceId.make("go-a");
    const instB = ProviderInstanceId.make("go-b");
    const instManual = ProviderInstanceId.make("agy-m");
    const instManualPeer = ProviderInstanceId.make("agy-p");

    const presentations = new Map<EnvironmentId, DeduplicatedLimitsPresentation>([
      [
        envLinux,
        makePresentation({
          os: "linux",
          providers: [
            makeLimitsProvider({
              instanceId: instA,
              driver: ProviderDriverKind.make("opencode"),
              usageLimits: {
                checkedAt: "2026-09-05T10:00:00.000Z",
                credentialFingerprint: "go-monthly:2027-01-09T09:42:49.000Z",
                windows: [],
              },
            }),
            makeLimitsProvider({
              instanceId: instManual,
              driver: ProviderDriverKind.make("antigravity"),
              auth: { status: "authenticated", email: "dev@example.com" },
            }),
          ],
        }),
      ],
      [
        envWin,
        makePresentation({
          os: "windows",
          providers: [
            makeLimitsProvider({
              instanceId: instB,
              driver: ProviderDriverKind.make("opencode"),
              usageLimits: {
                checkedAt: "2026-09-05T10:00:00.000Z",
                credentialFingerprint: "go-monthly:2027-01-09T09:42:49.000Z",
                windows: [],
              },
            }),
            makeLimitsProvider({
              instanceId: instManualPeer,
              driver: ProviderDriverKind.make("antigravity"),
              auth: { status: "authenticated", email: "dev@example.com" },
            }),
          ],
        }),
      ],
    ]);

    const goLimits = makeValidLimits("2026-09-05T12:10:00.000Z");
    const agyLimits = makeValidLimits("2026-09-05T12:11:00.000Z");
    const synced: Array<{ env: EnvironmentId; updates: unknown }> = [];
    const envResults: Array<{ env: EnvironmentId; failed: boolean }> = [];

    // Pass 1: RPC returns AsyncResult.Failure on envLinux -> both groups fall back to envWin and succeed.
    await refreshDeduplicatedUsageLimits({
      getPresentations: () => presentations,
      selectedEnvironmentIds: null,
      refreshProviders: async (environmentId) => {
        if (environmentId === envLinux) {
          return AsyncResult.failure(Cause.die("rpc disconnected"));
        }
        return {
          providers: [],
          refreshedUsageLimits: [
            { instanceId: instB, usageLimits: goLimits },
            { instanceId: instManualPeer, usageLimits: agyLimits },
          ],
        };
      },
      syncUsageLimits: async (environmentId, payload) => {
        synced.push({ env: environmentId, updates: payload.updates });
      },
      onEnvironmentResult: (env, failed) => envResults.push({ env, failed }),
    });

    // envLinux RPC failed, yet both groups resolved on envWin -> not marked failed.
    expect(envResults).toEqual([
      { env: envLinux, failed: false },
      { env: envWin, failed: false },
    ]);
    // Because envLinux was in rpcFailedEnvs, syncUsageLimits was skipped for envLinux.
    expect(synced).toEqual([]);

    // Subsequent plan demotes failed envLinux candidates below surviving envWin candidates.
    const nextPlan = planDeduplicatedUsageLimitsRefresh({
      presentations,
      selectedEnvironmentIds: null,
    });
    expect(nextPlan.groups.every((group) => group.candidates[0]?.environmentId === envWin)).toBe(
      true,
    );

    // Pass 2: test thrown rejection, probeFailed, and manual undefined fallback in a fresh state.
    resetDeduplicatedUsageLimitsRefreshStateForTests();
    let mode: "throw" | "probeFailed" = "throw";
    const refreshedEnvs: EnvironmentId[] = [];
    await refreshDeduplicatedUsageLimits({
      getPresentations: () => presentations,
      selectedEnvironmentIds: null,
      refreshProviders: async (environmentId) => {
        refreshedEnvs.push(environmentId);
        if (environmentId === envLinux) {
          if (mode === "throw") throw new Error("network boom");
          return {
            providers: [],
            refreshedUsageLimits: [
              {
                instanceId: instA,
                usageLimits: {
                  checkedAt: "2026-09-05T12:12:00.000Z",
                  windows: [],
                  unavailable: { reason: "probeFailed" },
                },
              },
            ],
          };
        }
        return {
          providers: [],
          refreshedUsageLimits: [
            { instanceId: instB, usageLimits: goLimits },
            { instanceId: instManualPeer, usageLimits: agyLimits },
          ],
        };
      },
      syncUsageLimits: async () => undefined,
    });
    expect(refreshedEnvs).toEqual([envLinux, envWin]);

    resetDeduplicatedUsageLimitsRefreshStateForTests();
    mode = "probeFailed";
    const probeFailedOrder: EnvironmentId[] = [];
    await refreshDeduplicatedUsageLimits({
      getPresentations: () => presentations,
      selectedEnvironmentIds: null,
      refreshProviders: async (environmentId) => {
        probeFailedOrder.push(environmentId);
        if (environmentId === envLinux) {
          return {
            providers: [],
            // instA returns probeFailed; instManual omitted (undefined on manual pass) -> both fall back.
            refreshedUsageLimits: [
              {
                instanceId: instA,
                usageLimits: {
                  checkedAt: "2026-09-05T12:12:00.000Z",
                  windows: [],
                  unavailable: { reason: "probeFailed" },
                },
              },
            ],
          };
        }
        return {
          providers: [],
          refreshedUsageLimits: [
            { instanceId: instB, usageLimits: goLimits },
            { instanceId: instManualPeer, usageLimits: agyLimits },
          ],
        };
      },
      syncUsageLimits: async () => undefined,
    });
    expect(probeFailedOrder).toEqual([envLinux, envWin]);
  });

  it("syncs peer usage limits with pre-refresh expectedAccountKey even on rollover and ignores sync errors", async () => {
    const envLinux = EnvironmentId.make("env-linux");
    const envWin = EnvironmentId.make("env-win");
    const envMac = EnvironmentId.make("env-mac");
    const instLinux = ProviderInstanceId.make("opencode");
    const instWin = ProviderInstanceId.make("opencode");
    const instMac = ProviderInstanceId.make("opencode");

    const presentations = new Map<EnvironmentId, DeduplicatedLimitsPresentation>([
      [
        envLinux,
        makePresentation({
          os: "linux",
          providers: [
            makeLimitsProvider({
              instanceId: instLinux,
              driver: ProviderDriverKind.make("opencode"),
              usageLimits: {
                checkedAt: "2026-09-05T11:00:00.000Z",
                credentialFingerprint: "go-monthly:2026-10-05T09:42:49.000Z",
                windows: [],
              },
            }),
          ],
        }),
      ],
      [
        envWin,
        makePresentation({
          os: "windows",
          providers: [
            makeLimitsProvider({
              instanceId: instWin,
              driver: ProviderDriverKind.make("opencode"),
              usageLimits: {
                checkedAt: "2026-09-05T11:00:00.000Z",
                credentialFingerprint: "go-monthly:2026-10-05T09:42:49.000Z",
                windows: [],
              },
            }),
          ],
        }),
      ],
      [
        envMac,
        makePresentation({
          os: "darwin",
          providers: [
            makeLimitsProvider({
              instanceId: instMac,
              driver: ProviderDriverKind.make("opencode"),
              usageLimits: {
                checkedAt: "2026-09-05T11:00:00.000Z",
                credentialFingerprint: "go-monthly:2026-10-05T09:42:49.000Z",
                windows: [],
              },
            }),
          ],
        }),
      ],
    ]);

    // Winner's checked limits rolled over to next month's reset anchor, while peer sync must keep pre-refresh key.
    const rolledLimits: ServerProviderUsageLimits = {
      ...makeValidLimits("2026-09-05T12:15:00.000Z"),
      credentialFingerprint: "go-monthly:2026-11-05T09:42:49.000Z",
    };
    const syncCalls: Array<{
      readonly env: EnvironmentId;
      readonly expectedAccountKey: string;
    }> = [];

    // Order by tie-break: envLinux < envMac < envWin (all linux/darwin non-windows; envLinux selected first).
    await expect(
      refreshDeduplicatedUsageLimits({
        getPresentations: () => presentations,
        selectedEnvironmentIds: null,
        refreshProviders: async (environmentId) => {
          expect(environmentId).toBe(envLinux);
          return {
            providers: [],
            refreshedUsageLimits: [{ instanceId: instLinux, usageLimits: rolledLimits }],
          };
        },
        syncUsageLimits: async (environmentId, payload) => {
          syncCalls.push({
            env: environmentId,
            expectedAccountKey: payload.updates[0]!.expectedAccountKey,
          });
          if (environmentId === envMac) {
            throw new Error("peer sync transient error");
          }
        },
      }),
    ).resolves.toBeUndefined();

    expect(syncCalls).toEqual([
      {
        env: envMac,
        expectedAccountKey: "opencode:credential:go-monthly:2026-10-05T09:42:49.000Z",
      },
      {
        env: envWin,
        expectedAccountKey: "opencode:credential:go-monthly:2026-10-05T09:42:49.000Z",
      },
    ]);
  });

  it("deduplicates shared hubIdentity, falls back on RPC failure, and reports unresolved env failures", async () => {
    const envLinux = EnvironmentId.make("env-linux");
    const envWin = EnvironmentId.make("env-win");
    const sharedSource = {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy" as const,
      label: "ProxyHub",
      endpoint: "http://10.42.0.1:8317",
      checkedAt: "2026-09-05T11:00:00.000Z",
      accounts: [],
    };
    const codexLinux = makeLimitsProvider({
      instanceId: ProviderInstanceId.make("codex-linux"),
      auth: { status: "authenticated", email: "codex@example.com" },
    });

    const presentations = new Map<EnvironmentId, DeduplicatedLimitsPresentation>([
      [
        envLinux,
        makePresentation({
          os: "linux",
          providers: [codexLinux],
          usageLimitSources: [sharedSource],
        }),
      ],
      [
        envWin,
        makePresentation({
          os: "windows",
          providers: [],
          usageLimitSources: [sharedSource],
        }),
      ],
    ]);

    const calls: Array<{
      readonly env: EnvironmentId;
      readonly instanceIds: readonly ProviderInstanceId[];
      readonly skipUsageLimitSources: boolean;
    }> = [];

    await refreshDeduplicatedUsageLimits({
      getPresentations: () => presentations,
      selectedEnvironmentIds: null,
      refreshProviders: async (environmentId, payload) => {
        calls.push({
          env: environmentId,
          instanceIds: payload.instanceIds,
          skipUsageLimitSources: payload.skipUsageLimitSources,
        });
        return {
          providers: [],
          refreshedUsageLimits:
            environmentId === envLinux
              ? [{ instanceId: codexLinux.instanceId, usageLimits: makeValidLimits() }]
              : [],
        };
      },
      syncUsageLimits: async () => undefined,
    });

    expect(calls).toEqual([
      {
        env: envLinux,
        instanceIds: [codexLinux.instanceId],
        skipUsageLimitSources: false,
      },
    ]);

    // Now test hub fallback + partial unresolved environment failure reporting.
    resetDeduplicatedUsageLimitsRefreshStateForTests();
    const envLinuxOnlySource = {
      id: UsageLimitSourceId.make("hub-local"),
      kind: "http" as const,
      label: "LocalOnly",
      endpoint: "http://127.0.0.1:9000",
      checkedAt: "2026-09-05T11:00:00.000Z",
      accounts: [],
    };
    const presentationsWithUnresolved = new Map<EnvironmentId, DeduplicatedLimitsPresentation>([
      [
        envLinux,
        makePresentation({
          os: "linux",
          providers: [codexLinux],
          usageLimitSources: [sharedSource, envLinuxOnlySource],
        }),
      ],
      [
        envWin,
        makePresentation({
          os: "windows",
          providers: [],
          usageLimitSources: [sharedSource],
        }),
      ],
    ]);

    const fallbackCalls: Array<{
      readonly env: EnvironmentId;
      readonly skipUsageLimitSources: boolean;
    }> = [];
    const results = new Map<EnvironmentId, boolean>();
    await refreshDeduplicatedUsageLimits({
      getPresentations: () => presentationsWithUnresolved,
      selectedEnvironmentIds: null,
      refreshProviders: async (environmentId, payload) => {
        fallbackCalls.push({
          env: environmentId,
          skipUsageLimitSources: payload.skipUsageLimitSources,
        });
        if (environmentId === envLinux) {
          throw new Error("linux down");
        }
        return { providers: [] };
      },
      syncUsageLimits: async () => undefined,
      onEnvironmentResult: (env, failed) => results.set(env, failed),
    });

    // shared hub fell back to envWin with skipUsageLimitSources: false; envLinux still had unresolved codexLinux + local hub.
    expect(fallbackCalls).toEqual([
      { env: envLinux, skipUsageLimitSources: false },
      { env: envWin, skipUsageLimitSources: false },
    ]);
    expect(results.get(envLinux)).toBe(true);
    expect(results.get(envWin)).toBe(false);
  });
});
