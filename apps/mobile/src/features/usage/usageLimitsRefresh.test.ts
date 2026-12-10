import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProviderUpdatedPayload,
  type ServerProviderUsageLimitsSyncEntry,
} from "@t3tools/contracts";
import {
  environmentIdsKey,
  refreshUsageLimits,
  resetDeduplicatedUsageLimitsRefreshStateForTests,
} from "@t3tools/client-runtime/state/usage";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

type RefreshResult = AsyncResult.AsyncResult<ServerProviderUpdatedPayload | void, string>;

const state = vi.hoisted(() => ({
  refresh: (
    _environmentId: string,
    _manual?: boolean,
    _rawInput?: {
      readonly limitsOnly?: boolean;
      readonly instanceIds?: readonly ProviderInstanceId[];
      readonly skipUsageLimitSources?: boolean;
      readonly refreshManualUsageLimits?: boolean;
    },
  ): Promise<RefreshResult> => {
    throw new Error("refresh not set up");
  },
  sync: (
    _environmentId: string,
    _updates: readonly ServerProviderUsageLimitsSyncEntry[],
  ): Promise<
    AsyncResult.AsyncResult<
      { readonly appliedInstanceIds: readonly ProviderInstanceId[] } | void,
      string
    >
  > => Promise.resolve(AsyncResult.success({ appliedInstanceIds: [] })),
}));
vi.mock("../../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentPresentations: {
      presentationsWithProvidersAtom: Atom.make(new Map<string, unknown>()),
    },
  };
});
vi.mock("../../state/server", async () => {
  const Effect = await import("effect/Effect");
  return {
    serverEnvironment: {
      refreshProviders: {
        label: "refresh providers",
        run: (
          _registry: unknown,
          input: {
            readonly environmentId: string;
            readonly input: {
              readonly limitsOnly?: boolean;
              readonly instanceIds?: readonly ProviderInstanceId[];
              readonly skipUsageLimitSources?: boolean;
              readonly refreshManualUsageLimits?: boolean;
            };
          },
        ) => {
          expect(input.input.limitsOnly).toBe(true);
          return Effect.promise(() =>
            state.refresh(input.environmentId, input.input.refreshManualUsageLimits, input.input),
          ).pipe(
            Effect.flatMap((result) =>
              result._tag === "Failure"
                ? Effect.failCause(result.cause)
                : Effect.succeed(result._tag === "Success" ? result.value : undefined),
            ),
          );
        },
      },
      syncProviderUsageLimits: {
        label: "sync provider usage limits",
        run: (
          _registry: unknown,
          input: {
            readonly environmentId: string;
            readonly input: { readonly updates: readonly ServerProviderUsageLimitsSyncEntry[] };
          },
        ) =>
          Effect.promise(() => state.sync(input.environmentId, input.input.updates)).pipe(
            Effect.flatMap((result) =>
              result._tag === "Failure"
                ? Effect.failCause(result.cause)
                : Effect.succeed(result._tag === "Success" ? result.value : undefined),
            ),
          ),
      },
    },
  };
});

import { environmentPresentations } from "../../state/presentation";
import {
  limitsAutoRefreshSetAtom,
  limitsRefreshFailuresAtom,
  refreshEnvironmentLimits,
  refreshSelectedEnvironmentLimits,
} from "./usageLimitsRefresh";

const presentationsWithProvidersAtom =
  environmentPresentations.presentationsWithProvidersAtom as unknown as Atom.Writable<
    Map<string, unknown>
  >;

beforeEach(() => {
  resetDeduplicatedUsageLimitsRefreshStateForTests();
});
afterEach(() => {
  resetDeduplicatedUsageLimitsRefreshStateForTests();
});

const success: RefreshResult = AsyncResult.success(undefined);
const failure: RefreshResult = AsyncResult.failure(Cause.fail("offline"));

function setup(refresh: typeof state.refresh) {
  state.refresh = refresh;
  const registry = AtomRegistry.make();
  return {
    registry,
    failures: (ids: readonly EnvironmentId[]) => {
      const atom = limitsRefreshFailuresAtom(environmentIdsKey(ids));
      registry.mount(atom);
      return registry.get(atom);
    },
  };
}

it("keeps a newer environment failure when an older refresh finishes", async () => {
  const a = EnvironmentId.make("mobile-limits-a");
  const b = EnvironmentId.make("mobile-limits-b");
  const pending = Promise.withResolvers<RefreshResult>();
  const { registry, failures } = setup((environmentId, manual) => {
    expect(manual).toBe(environmentId === a ? true : undefined);
    return environmentId === a ? pending.promise : Promise.resolve(failure);
  });
  failures([a, b]);
  const first = refreshEnvironmentLimits(registry, a);
  await refreshEnvironmentLimits(registry, b, { automatic: true });
  expect(failures([a, b])).toEqual([b]);
  pending.resolve(success);
  await first;
  expect(failures([a, b])).toEqual([b]);
});

it("does not let an older refresh clear a newer failure for the same environment", async () => {
  const a = EnvironmentId.make("mobile-limits-race-a");
  const b = EnvironmentId.make("mobile-limits-race-b");
  const aFirst = Promise.withResolvers<RefreshResult>();
  const bFirst = Promise.withResolvers<RefreshResult>();
  let aCalls = 0;
  const { registry, failures } = setup((environmentId) =>
    environmentId === b
      ? bFirst.promise
      : ++aCalls === 1
        ? aFirst.promise
        : Promise.resolve(failure),
  );
  failures([a, b]);
  const older = Promise.all([
    refreshEnvironmentLimits(registry, a, { automatic: true }),
    refreshEnvironmentLimits(registry, b, { automatic: true }),
  ]);
  aFirst.resolve(success);
  await refreshUsageLimits(a, () => aFirst.promise);
  await refreshEnvironmentLimits(registry, a);
  expect(failures([a])).toEqual([a]);
  bFirst.resolve(success);
  await older;
  expect(failures([a, b])).toEqual([a]);
});

it("skips an automatic refresh inside the throttle window without touching the outcome", async () => {
  const a = EnvironmentId.make("mobile-limits-throttle");
  const { registry, failures } = setup(() => Promise.resolve(failure));
  failures([a]);
  await refreshEnvironmentLimits(registry, a);
  expect(failures([a])).toEqual([a]);
  state.refresh = () => Promise.resolve(success);
  await refreshEnvironmentLimits(registry, a, { automatic: true });
  expect(failures([a])).toEqual([a]);
  await refreshEnvironmentLimits(registry, a);
  expect(failures([a])).toEqual([]);
});

it("keeps an environment id containing a comma as one environment", async () => {
  const id = EnvironmentId.make("lab,west");
  const requested: string[] = [];
  const firstRequest = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<RefreshResult>();
  const { registry, failures } = setup((environmentId) => {
    requested.push(environmentId);
    firstRequest.resolve();
    return pending.promise;
  });
  registry.mount(limitsAutoRefreshSetAtom(environmentIdsKey([id])));
  await firstRequest.promise;
  expect(requested).toEqual(["lab,west"]);

  pending.resolve(failure);
  await refreshEnvironmentLimits(registry, id);
  expect(failures([id])).toEqual([id]);
});

it("deduplicates shared accounts across connected environments and syncs limits to the peer", async () => {
  const linuxId = EnvironmentId.make("mobile-linux");
  const windowsId = EnvironmentId.make("mobile-windows");
  const linuxAgy = ProviderInstanceId.make("agy-linux");
  const windowsAgy = ProviderInstanceId.make("agy-windows");
  const checkedLimits = {
    checkedAt: "2026-10-25T16:05:00.000Z",
    windows: [
      {
        id: "gemini-5h",
        kind: "session" as const,
        label: "Gemini 5-hour",
        usedPercent: 10,
        windowDurationMins: 300,
        resetsAt: "2026-10-25T20:00:00.000Z",
      },
    ],
  };

  const refreshCalls: Array<{
    readonly env: string;
    readonly instanceIds?: readonly ProviderInstanceId[];
    readonly skipUsageLimitSources?: boolean;
  }> = [];
  const syncCalls: Array<{
    readonly env: string;
    readonly updates: readonly ServerProviderUsageLimitsSyncEntry[];
  }> = [];

  const { registry } = setup(async (environmentId, _manual, rawInput) => {
    refreshCalls.push({
      env: environmentId,
      ...(rawInput?.instanceIds ? { instanceIds: rawInput.instanceIds } : {}),
      ...(rawInput?.skipUsageLimitSources !== undefined
        ? { skipUsageLimitSources: rawInput.skipUsageLimitSources }
        : {}),
    });
    return AsyncResult.success({
      providers: [],
      refreshedUsageLimits: [{ instanceId: linuxAgy, usageLimits: checkedLimits }],
    });
  });
  state.sync = async (environmentId, updates) => {
    syncCalls.push({ env: environmentId, updates });
    return AsyncResult.success({ appliedInstanceIds: [windowsAgy] });
  };

  const baseProvider = (instanceId: ProviderInstanceId) => ({
    instanceId,
    driver: ProviderDriverKind.make("antigravity"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready" as const,
    auth: { status: "authenticated" as const, email: "shared@example.com" },
    checkedAt: "2026-10-25T16:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  });
  registry.set(
    presentationsWithProvidersAtom,
    new Map([
      [
        linuxId,
        {
          entry: { target: { _tag: "RemoteConnectionTarget", label: "WSL" } },
          connection: { phase: "connected" },
          serverConfig: {
            environment: { platform: { os: "linux" } },
            providers: [baseProvider(linuxAgy)],
          },
        },
      ],
      [
        windowsId,
        {
          entry: { target: { _tag: "PrimaryConnectionTarget", label: "PC" } },
          connection: { phase: "connected" },
          serverConfig: {
            environment: { platform: { os: "windows" } },
            providers: [baseProvider(windowsAgy)],
          },
        },
      ],
    ]),
  );

  try {
    await refreshSelectedEnvironmentLimits(registry, null);
  } finally {
    registry.set(presentationsWithProvidersAtom, new Map());
  }

  expect(refreshCalls).toEqual([
    {
      env: linuxId,
      instanceIds: [linuxAgy],
      skipUsageLimitSources: true,
    },
  ]);
  expect(syncCalls).toEqual([
    {
      env: windowsId,
      updates: [
        {
          instanceId: windowsAgy,
          driver: ProviderDriverKind.make("antigravity"),
          expectedAccountKey: "antigravity:email:shared@example.com",
          usageLimits: checkedLimits,
        },
      ],
    },
  ]);
});
