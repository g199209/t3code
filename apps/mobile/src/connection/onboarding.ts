import {
  MOBILE_HUB_STORAGE,
  makeMobileHub,
  watchMobileHub,
} from "@t3tools/client-runtime/mobile-hub";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AppState, Platform } from "react-native";
import * as SecureStore from "expo-secure-store";
import { getRandomBytes } from "expo-crypto";
import { appAtomRegistry } from "../state/atom-registry";
import { ConnectionOnboarding } from "@t3tools/client-runtime/connection";
import {
  createAtomCommandScheduler,
  createRuntimeCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import { connectionAtomRuntime } from "./runtime";

const onboardingScheduler = createAtomCommandScheduler();

const mobileHub = makeMobileHub({
  name: Platform.OS === "ios" ? "iOS" : "Android",
  random: (n) => getRandomBytes(n),
  read: () => SecureStore.getItemAsync(MOBILE_HUB_STORAGE),
  write: (value) => SecureStore.setItemAsync(MOBILE_HUB_STORAGE, value),
  fetch: (input, init) => fetch(input, init),
});
const syncHub = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:hub:sync",
  execute: (_input: null) => mobileHub.sync,
});

export function watchHubs() {
  return watchMobileHub(
    () => runAtomCommand(appAtomRegistry, syncHub, null, { reportFailure: false }),
    () => AppState.currentState === "active",
    (wake) => {
      const sub = AppState.addEventListener("change", wake);
      return () => sub.remove();
    },
  );
}

export const connectPairingUrl = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:connection:connect-pairing-url",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "singleFlight",
    // The same link used for another machine needs its own expected-machine check.
    key: (input: { readonly pairingUrl: string; readonly expectedEnvironmentId?: EnvironmentId }) =>
      JSON.stringify([input.pairingUrl, input.expectedEnvironmentId ?? null]),
  },
  execute: (input: {
    readonly pairingUrl: string;
    readonly expectedEnvironmentId?: EnvironmentId;
  }) => mobileHub.pair(input),
});

export const updateBearerConnection = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:connection:update-bearer",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "serial",
    key: (input: { readonly environmentId: EnvironmentId }) => input.environmentId,
  },
  execute: (input: { readonly environmentId: EnvironmentId; readonly httpBaseUrl: string }) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.updateBearer(input)),
    ),
});

export const reachesEnvironment = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:connection:reaches-environment",
  execute: (input: { readonly host: string; readonly environmentId: EnvironmentId }) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.reaches(input)),
    ),
});

export const pairRouteDirectly = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile:connection:pair-route-directly",
  scheduler: onboardingScheduler,
  concurrency: {
    mode: "singleFlight",
    key: (input: ConnectionOnboarding.DirectPairingInput) => input.routeId,
  },
  execute: (input: ConnectionOnboarding.DirectPairingInput) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.pairDirectly(input)),
    ),
});
