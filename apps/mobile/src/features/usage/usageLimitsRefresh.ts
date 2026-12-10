import { EnvironmentId } from "@t3tools/contracts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  refreshDeduplicatedUsageLimits,
  refreshUsageLimits,
} from "@t3tools/client-runtime/state/usage";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";

/**
 * Whether the last finished limits refresh for an environment failed. Not kept
 * alive: the limits view mounts it, and leaving the view forgets old failures.
 */
const limitsRefreshFailedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(false).pipe(Atom.withLabel(`mobile:limits-refresh-failed:${environmentId}`)),
);

type OptionalPresentationAtoms = Partial<typeof environmentPresentations>;

function readProvidersPresentations(registry: AtomRegistry.AtomRegistry) {
  const atom = (environmentPresentations as OptionalPresentationAtoms | undefined)
    ?.presentationsWithProvidersAtom;
  return atom ? { atom, presentations: registry.get(atom) } : null;
}

export async function refreshEnvironmentLimits(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  options: { readonly automatic?: boolean } = {},
): Promise<void> {
  const result = await refreshUsageLimits(
    environmentId,
    () =>
      runAtomCommand(
        registry,
        serverEnvironment.refreshProviders,
        {
          environmentId,
          input: {
            limitsOnly: true,
            ...(options.automatic ? {} : { refreshManualUsageLimits: true }),
          },
        },
        { reportFailure: false },
      ),
    options.automatic,
  );
  if (result === undefined) return;
  registry.set(limitsRefreshFailedAtom(environmentId), result._tag === "Failure");
}

export async function refreshSelectedEnvironmentLimits(
  registry: AtomRegistry.AtomRegistry,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  options: { readonly automatic?: boolean } = {},
): Promise<void> {
  const loaded = readProvidersPresentations(registry);
  const hasServerConfig =
    loaded !== null &&
    [...loaded.presentations.values()].some((presentation) => presentation.serverConfig !== null);
  if (!loaded || !hasServerConfig) {
    const targetIds =
      selectedEnvironmentIds !== null
        ? [...selectedEnvironmentIds]
        : [...(loaded?.presentations ?? [])]
            .filter(([, presentation]) => presentation.connection.phase === "connected")
            .map(([environmentId]) => environmentId);
    await Promise.all(
      targetIds.map((environmentId) => refreshEnvironmentLimits(registry, environmentId, options)),
    );
    return;
  }

  const serverWithSync = serverEnvironment as Partial<typeof serverEnvironment> &
    Pick<typeof serverEnvironment, "refreshProviders">;
  await refreshDeduplicatedUsageLimits({
    getPresentations: () => registry.get(loaded.atom),
    selectedEnvironmentIds,
    automatic: options.automatic ?? false,
    refreshProviders: (environmentId, input) =>
      runAtomCommand(
        registry,
        serverEnvironment.refreshProviders,
        { environmentId, input },
        { reportFailure: false },
      ),
    syncUsageLimits: (environmentId, input) =>
      serverWithSync.syncProviderUsageLimits
        ? runAtomCommand(
            registry,
            serverWithSync.syncProviderUsageLimits,
            { environmentId, input },
            { reportFailure: false },
          )
        : Promise.resolve(),
    onEnvironmentResult: (environmentId, failed) => {
      registry.set(limitsRefreshFailedAtom(environmentId), failed);
    },
  });
}

// Mounting starts an automatic refresh, which refreshUsageLimits throttles to
// one every few minutes per environment.
const limitsAutoRefreshAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    void refreshEnvironmentLimits(get.registry, environmentId, { automatic: true });
  }).pipe(Atom.withLabel(`mobile:limits-auto-refresh:${environmentId}`)),
);

function splitEnvironmentIds(key: string): EnvironmentId[] {
  return key === "" ? [] : (JSON.parse(key) as string[]).map((id) => EnvironmentId.make(id));
}

/** Keyed by a sorted, JSON-encoded id list so equal selections share one atom. */
export const limitsAutoRefreshSetAtom = Atom.family((environmentIds: string) =>
  Atom.make((get) => {
    const ids = splitEnvironmentIds(environmentIds);
    const loaded = readProvidersPresentations(get.registry);
    const hasServerConfig =
      loaded !== null &&
      [...loaded.presentations.values()].some((presentation) => presentation.serverConfig !== null);
    if (hasServerConfig) {
      void refreshSelectedEnvironmentLimits(get.registry, new Set(ids), { automatic: true });
      return;
    }
    for (const environmentId of ids) {
      get(limitsAutoRefreshAtom(environmentId));
    }
  }),
);

export const limitsRefreshFailuresAtom = Atom.family((environmentIds: string) =>
  Atom.make((get) =>
    splitEnvironmentIds(environmentIds).filter((environmentId) =>
      get(limitsRefreshFailedAtom(environmentId)),
    ),
  ),
);
