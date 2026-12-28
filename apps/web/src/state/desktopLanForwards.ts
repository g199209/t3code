import { useAtomValue } from "@effect/atom-react";
import type { DesktopLanForward } from "@t3tools/contracts/ipc";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

const empty: readonly DesktopLanForward[] = [];

const desktopLanForwardsAtom = Atom.make(() => {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  const getLanForwards = bridge?.getLanForwards;
  if (getLanForwards === undefined) return Stream.succeed(empty);
  return Stream.fromEffectSchedule(
    Effect.promise(() => getLanForwards().catch(() => empty)),
    Schedule.spaced("2 seconds"),
  );
});

const desktopAndroidUpdateAddressAtom = Atom.make(() => {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  const getAddress = bridge?.getAndroidUpdateAddress;
  if (getAddress === undefined) return Stream.succeed(null);
  return Stream.fromEffectSchedule(
    Effect.promise(() => getAddress().catch(() => null)),
    Schedule.spaced("2 seconds"),
  );
});

export function useDesktopAndroidUpdateAddress(): string | null {
  return AsyncResult.getOrElse(useAtomValue(desktopAndroidUpdateAddressAtom), () => null);
}

export function useDesktopLanForwards(): readonly DesktopLanForward[] {
  return AsyncResult.getOrElse(useAtomValue(desktopLanForwardsAtom), () => empty);
}

export function useDesktopLanForward(environmentId: EnvironmentId | null): string | null {
  return useDesktopLanForwards().find((item) => item.environmentId === environmentId)?.url ?? null;
}
