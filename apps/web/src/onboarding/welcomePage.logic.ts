import {
  managedCapabilityDenial,
  type ManagedPolicySummary,
} from "@t3tools/contracts/managedPolicy";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { isVendorCliInstallDriver } from "@t3tools/shared/vendorCliInstall";

import { getOnboardingProviderState } from "./providerReadiness.logic";

type ComputerSettings = Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;

// Ready agents first, then ones that need a sign-in or a look. Never ranked by vendor.
const FOUND_ORDER = { ready: 0, signIn: 1, attention: 2, install: 3 } as const;
type FoundState = keyof typeof FOUND_ORDER;

const isFoundState = (state: string): state is FoundState => state in FOUND_ORDER;

const ACP_REGISTRY_DRIVER = ProviderDriverKind.make("acpRegistry");
// Dev servers register this free agent (see ProviderInstanceRegistryHydration.ts). It is always
// ready, so it would tell a new machine it is set up; it waits under More agents instead.
const DEV_REPLAY_INSTANCE_ID = ProviderInstanceId.make("devReplay");

/**
 * An agent's state for new threads on this computer. The server also lists agents that only some
 * projects turn on, lists an agent it could not load as off, which Turn on cannot fix, and can pass
 * a CLI whose version it knows is broken.
 */
export function welcomeAgentState(
  provider: ServerProvider,
  settings: ComputerSettings | null | undefined,
) {
  if (!isProviderAvailable(provider)) return "attention";
  if (settings && !resolveProjectProviderInstanceEnabled(settings, null, provider.instanceId)) {
    return "disabled";
  }
  const state = getOnboardingProviderState(provider);
  if (state === "ready" && provider.compatibilityAdvisory?.status === "broken") return "attention";
  // An ACP agent that is not prepared reports the same fields as one still being checked.
  return state === "checking" && provider.driver === ACP_REGISTRY_DRIVER ? "attention" : state;
}

export const welcomeGuidesSetup = (provider: ServerProvider) =>
  provider.setup?.canInstall === true ||
  provider.setup?.canAuthenticate === true ||
  (provider.setup === undefined && isVendorCliInstallDriver(provider.driver));

export const welcomeGuidesInstance = (
  allowed: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId,
) => allowed.some((provider) => provider.instanceId === instanceId && welcomeGuidesSetup(provider));

export function groupWelcomeAgents(
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  settings: ComputerSettings | null | undefined,
  nameOf: (provider: ServerProvider) => string,
  isAllowed: (provider: ServerProvider) => boolean,
) {
  const found: Array<{ readonly provider: ServerProvider; readonly state: FoundState }> = [];
  const available: ServerProvider[] = [];
  const allowed = (providers ?? []).filter(isAllowed);
  let checking = providers == null;
  let readyCount = 0;
  for (const provider of allowed) {
    const state = welcomeAgentState(provider, settings);
    const devReplay = provider.instanceId === DEV_REPLAY_INSTANCE_ID;
    if (state === "ready" && !devReplay) readyCount += 1;
    if (state === "checking") checking = true;
    if (
      isFoundState(state) &&
      !devReplay &&
      (state !== "install" || settings?.providerInstances[provider.instanceId] !== undefined)
    ) {
      found.push({ provider, state });
    } else {
      available.push(provider);
    }
  }
  const byName = (a: ServerProvider, b: ServerProvider) => nameOf(a).localeCompare(nameOf(b));
  found.sort(
    (a, b) => FOUND_ORDER[a.state] - FOUND_ORDER[b.state] || byName(a.provider, b.provider),
  );
  available.sort(byName);
  return {
    checking,
    readyCount,
    found: found.map((entry) => entry.provider),
    available,
  };
}

/** A CLI the server knows is too old or otherwise broken for T3 Code; Settings updates it. */
export function isBrokenVersion(provider: ServerProvider) {
  return provider.installed && provider.compatibilityAdvisory?.status === "broken";
}

/**
 * The phone joins by signing in to T3 Connect, which shares the primary computer. Another
 * computer, a build without T3 Connect, or a policy that turns it off gets no Phone section.
 */
export function welcomeOffersPhone(input: {
  readonly isPrimary: boolean;
  readonly cloud: boolean;
  // Relay read and write access, which sharing this computer through T3 Connect needs.
  readonly canShare: boolean;
  readonly policy: ManagedPolicySummary | undefined;
}) {
  return (
    input.isPrimary &&
    input.cloud &&
    input.canShare &&
    managedCapabilityDenial(input.policy, "remoteClients") === undefined &&
    managedCapabilityDenial(input.policy, "connect") === undefined
  );
}
