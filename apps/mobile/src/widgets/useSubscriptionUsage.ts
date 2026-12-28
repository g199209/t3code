import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { refreshDeduplicatedUsageLimits } from "@t3tools/client-runtime/state/usage";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { isAppActive, subscribeAppState } from "../lib/appState";
import { appAtomRegistry } from "../state/atom-registry";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { environmentShell } from "../state/shell";
import { installGatedSubscriptionUsageRefresh } from "./subscriptionUsageWidgetGate";
import { createWidgetRefresher, WIDGET_REFRESH_INTERVAL } from "./subscriptionUsageSnapshot";
import { subscriptionUsageWidgetPresence } from "./subscriptionUsageWidgetPresence";

// A shell that failed never goes live, and its environment still needs fresh quotas.
const shellSettledAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const shell = get(environmentShell.stateValueAtom(environmentId));
    return shell.status === "live" || Option.isSome(shell.error);
  }),
);

/**
 * Connected environments whose thread list has loaded. A refresh re-probes every provider on
 * the host, so on a cold start it waits until it cannot compete with the thread list.
 */
const refreshableEnvironmentsAtom = Atom.make((get) =>
  [...get(environmentPresentations.presentationsAtom)]
    .filter(
      ([environmentId, presentation]) =>
        presentation.connection.phase === "connected" && get(shellSettledAtom(environmentId)),
    )
    .map(([environmentId]) => environmentId),
);

/**
 * App-lifetime worker that keeps provider quotas fresh for the usage widget:
 * on resume, on every connection change, and on a fixed interval while active
 * and a SubscriptionUsage home-screen widget is installed.
 */
export function installSubscriptionUsageRefresh(): () => void {
  const refreshEnvironment = (environmentId: EnvironmentId) =>
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.refreshProviders,
      { environmentId, input: { limitsOnly: true } },
      { label: serverEnvironment.refreshProviders.label, reportFailure: false },
    );
  const fallbackRefresh = createWidgetRefresher(refreshEnvironment);

  return installGatedSubscriptionUsageRefresh({
    isAppActive,
    isCatalogReady: () => appAtomRegistry.get(environmentCatalog.catalogValueAtom).isReady,
    getRefreshableEnvironments: () => appAtomRegistry.get(refreshableEnvironmentsAtom),
    refreshEnvironment,
    refreshEnvironments: async (refreshableIds, nowMs) => {
      if (refreshableIds.length === 0) return;
      const presentationsAtom = (
        environmentPresentations as Partial<typeof environmentPresentations> | undefined
      )?.presentationsWithProvidersAtom;
      const presentations = presentationsAtom ? appAtomRegistry.get(presentationsAtom) : undefined;
      const hasServerConfig =
        presentations !== undefined &&
        [...presentations.values()].some((presentation) => presentation.serverConfig !== null);
      if (presentationsAtom && hasServerConfig) {
        const serverWithSync = serverEnvironment as Partial<typeof serverEnvironment> &
          Pick<typeof serverEnvironment, "refreshProviders">;
        await refreshDeduplicatedUsageLimits({
          getPresentations: () => appAtomRegistry.get(presentationsAtom),
          selectedEnvironmentIds: new Set(refreshableIds),
          automatic: true,
          cooldownMs: WIDGET_REFRESH_INTERVAL,
          refreshProviders: (environmentId, input) =>
            runAtomCommand(
              appAtomRegistry,
              serverEnvironment.refreshProviders,
              { environmentId, input },
              { label: serverEnvironment.refreshProviders.label, reportFailure: false },
            ),
          syncUsageLimits: (environmentId, input) =>
            serverWithSync.syncProviderUsageLimits
              ? runAtomCommand(
                  appAtomRegistry,
                  serverWithSync.syncProviderUsageLimits,
                  { environmentId, input },
                  { label: serverWithSync.syncProviderUsageLimits.label, reportFailure: false },
                )
              : Promise.resolve(),
        });
        return;
      }
      await fallbackRefresh(refreshableIds, nowMs);
    },
    resetRefreshCooldown: () => fallbackRefresh.resetCooldown(),
    subscribeCatalog: (onChange) =>
      appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, onChange),
    subscribeEnvironments: (onChange) =>
      appAtomRegistry.subscribe(refreshableEnvironmentsAtom, onChange, { immediate: true }),
    subscribeAppState,
    widgetPresence: subscriptionUsageWidgetPresence,
  });
}
