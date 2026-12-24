import type {
  DesktopLanForward,
  DesktopSshEnvironmentTarget,
  EnvironmentId,
} from "@t3tools/contracts";
import { fetchRemoteEnvironmentDescriptor } from "@t3tools/client-runtime/environment";
import { ConnectionCatalogDocument } from "@t3tools/client-runtime/platform";
import { ANDROID_UPDATE_PORT } from "@t3tools/shared/androidUpdate";
import { isPrivateNetworkHost, isSharedAddressSpaceHost } from "@t3tools/shared/hostClassification";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopConnectionCatalogStore from "../app/DesktopConnectionCatalogStore.ts";
import * as DesktopManagedPolicy from "../app/DesktopManagedPolicy.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as DesktopAndroidUpdate from "../updates/DesktopAndroidUpdate.ts";
import * as DesktopBackendPool from "./DesktopBackendPool.ts";
import type { DesktopBackendStartConfig } from "./DesktopBackendManager.ts";
import * as DesktopLanSocket from "./DesktopLanSocket.ts";
import * as DesktopNetworkInterfaces from "./DesktopNetworkInterfaces.ts";
import { resolveLanAdvertisedHost } from "./DesktopServerExposure.ts";

const FIRST_LAN_FORWARD_PORT = 3774;
const CATALOG = Schema.decodeEffect(Schema.fromJsonString(ConnectionCatalogDocument));

export class DesktopLanForwards extends Context.Service<
  DesktopLanForwards,
  {
    readonly run: Effect.Effect<void>;
    readonly list: Effect.Effect<readonly DesktopLanForward[]>;
    readonly changes: Stream.Stream<readonly DesktopLanForward[]>;
    readonly androidUpdateAddress: Effect.Effect<string | null>;
  }
>()("@t3tools/desktop/backend/DesktopLanForwards") {}

type ActiveForward = DesktopLanForward & {
  readonly host: string;
  readonly port: number;
  readonly target: string;
  readonly close: () => void;
};

const make = Effect.fn("DesktopLanForwards.make")(function* (
  androidUpdate: DesktopAndroidUpdate.PublishedAndroidUpdate | null,
) {
  const catalog = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
  const settings = yield* DesktopAppSettings.DesktopAppSettings;
  const config = yield* DesktopConfig.DesktopConfig;
  const policy = yield* DesktopManagedPolicy.DesktopManagedPolicy;
  const interfaces = yield* DesktopNetworkInterfaces.DesktopNetworkInterfaces;
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const ssh = yield* DesktopSshEnvironment.DesktopSshEnvironment;
  const httpClient = yield* HttpClient.HttpClient;
  const workers = yield* FiberMap.make<EnvironmentId, void>();
  const active = new Map<EnvironmentId, ActiveForward>();
  const published = yield* SubscriptionRef.make<readonly DesktopLanForward[]>([]);
  const sshUrls = new Map<EnvironmentId, URL>();
  const wslIds = new WeakMap<DesktopBackendStartConfig, EnvironmentId>();
  let catalogRevision = -1;
  let sshTargets = new Map<EnvironmentId, DesktopSshEnvironmentTarget>();
  let updateListener: {
    readonly host: string;
    readonly url: string;
    readonly close: () => void;
  } | null = null;

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const forward of active.values()) forward.close();
      active.clear();
      updateListener?.close();
    }),
  );

  const descriptor = (url: URL) =>
    fetchRemoteEnvironmentDescriptor({
      httpBaseUrl: url.href,
      timeoutMs: 2_000,
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.option,
      Effect.map(Option.filter((state) => !state.capabilities.unauthenticatedAccess)),
    );

  const refreshSsh = Effect.fn("DesktopLanForwards.refreshSsh")(function* (
    id: EnvironmentId,
    target: DesktopSshEnvironmentTarget,
  ) {
    const existing = sshUrls.get(id);
    if (existing !== undefined) {
      const state = yield* descriptor(existing);
      if (Option.isSome(state) && state.value.environmentId === id) return;
      if (sshTargets.get(id) !== target) return;
      sshUrls.delete(id);
    }
    const bootstrap = yield* ssh
      .ensureEnvironment(target, { unattended: true })
      .pipe(Effect.option);
    if (Option.isNone(bootstrap)) return;
    const url = new URL(bootstrap.value.httpBaseUrl);
    const state = yield* descriptor(url);
    if (sshTargets.get(id) === target && Option.isSome(state) && state.value.environmentId === id) {
      sshUrls.set(id, url);
    }
  });

  const readSshTargets = Effect.fn("DesktopLanForwards.readSshTargets")(function* () {
    const revision = yield* catalog.revision;
    if (revision === catalogRevision) return;
    const contents = yield* catalog.get;
    const next = new Map<EnvironmentId, DesktopSshEnvironmentTarget>();
    if (Option.isSome(contents)) {
      const document = yield* CATALOG(contents.value);
      const disabled = new Set(document.disabledEnvironmentIds);
      const profiles = new Map(document.profiles.map((profile) => [profile.connectionId, profile]));
      for (const target of document.targets) {
        if (target._tag !== "SshConnectionTarget" || disabled.has(target.environmentId)) continue;
        const profile = profiles.get(target.connectionId);
        if (
          profile?._tag === "SshConnectionProfile" &&
          profile.environmentId === target.environmentId &&
          !next.has(target.environmentId)
        ) {
          const previous = sshTargets.get(target.environmentId);
          next.set(
            target.environmentId,
            previous !== undefined &&
              previous.alias === profile.target.alias &&
              previous.hostname === profile.target.hostname &&
              previous.username === profile.target.username &&
              previous.port === profile.target.port
              ? previous
              : profile.target,
          );
        }
      }
    }
    for (const [id, target] of sshTargets) {
      if (next.get(id) === target) continue;
      yield* FiberMap.remove(workers, id);
      sshUrls.delete(id);
    }
    sshTargets = next;
    catalogRevision = revision;
  });

  const addWslTargets = Effect.fn("DesktopLanForwards.addWslTargets")(function* (
    targets: Map<EnvironmentId, URL>,
  ) {
    if (!(yield* settings.get).localEnvironmentEnabled) return;
    for (const instance of yield* pool.list) {
      const current = yield* instance.currentConfig;
      if (
        Option.isNone(current) ||
        !current.value.runningDistro ||
        !(yield* instance.snapshot).ready
      ) {
        continue;
      }
      const { httpBaseUrl } = current.value;
      let id = wslIds.get(current.value);
      if (id === undefined) {
        const state = yield* descriptor(httpBaseUrl);
        if (Option.isNone(state)) continue;
        id = state.value.environmentId;
        wslIds.set(current.value, id);
      }
      targets.set(id, httpBaseUrl);
    }
  });

  const publish = Effect.fn("DesktopLanForwards.publish")(function* (
    environmentId: EnvironmentId,
    target: URL,
    host: string,
  ) {
    const stored = (yield* settings.get).lanForwardPorts ?? {};
    const key = `environment:${environmentId}`;
    const saved = stored[key];
    const reserved = new Set(Object.values(stored));
    for (let port = saved ?? FIRST_LAN_FORWARD_PORT; port <= (saved ?? 65535); port++) {
      if (saved === undefined && (reserved.has(port) || port === ANDROID_UPDATE_PORT)) continue;
      const listener = yield* DesktopLanSocket.listen({ host, port, target }).pipe(
        Effect.catchIf(
          (error) =>
            saved === undefined &&
            typeof error.cause === "object" &&
            error.cause !== null &&
            "code" in error.cause &&
            error.cause.code === "EADDRINUSE",
          () => Effect.succeed(null),
        ),
      );
      if (listener === null) continue;
      yield* Effect.gen(function* () {
        if (saved === undefined) yield* settings.rememberLanForwardPort(key, listener.port);
        active.set(environmentId, {
          environmentId,
          url: `http://${host}:${listener.port}`,
          port: listener.port,
          host,
          target: target.href,
          close: listener.close,
        });
      }).pipe(Effect.onError(() => Effect.sync(listener.close)));
      return;
    }
    yield* Effect.logWarning("No LAN forwarding port is available.", { environmentId });
  });

  const reconcile = Effect.fn("DesktopLanForwards.reconcile")(function* () {
    const previous = [...active.values()];
    const allowed = yield* policy.read.pipe(
      Effect.map((result) => result?.document.limits?.clients?.includes("remote") ?? true),
      Effect.orElseSucceed(() => false),
    );
    const network = allowed ? yield* interfaces.read : {};
    const lan = Object.fromEntries(
      Object.entries(network).map(([name, addresses]) => [
        name,
        addresses?.filter(
          ({ address, internal, family }) =>
            family === "IPv4" &&
            !internal &&
            (isPrivateNetworkHost(address) || isSharedAddressSpaceHost(address)),
        ),
      ]),
    );
    const preferred = Option.getOrUndefined(config.desktopLanHostOverride);
    const host =
      (preferred &&
      Object.values(lan).some((entries) => entries?.some(({ address }) => address === preferred))
        ? preferred
        : resolveLanAdvertisedHost(lan, undefined)) ??
      Object.values(lan).flatMap((entries) => entries ?? [])[0]?.address;

    if (updateListener !== null && updateListener.host !== host) {
      updateListener.close();
      updateListener = null;
    }
    if (androidUpdate !== null && host !== undefined && updateListener === null) {
      const listener = yield* DesktopAndroidUpdate.listen({
        host,
        port: ANDROID_UPDATE_PORT,
        publication: androidUpdate,
      }).pipe(Effect.tapError(Effect.logWarning), Effect.option);
      if (Option.isSome(listener)) updateListener = { host, ...listener.value };
    }

    const targets = new Map<EnvironmentId, URL>();
    if (host !== undefined) {
      yield* readSshTargets();
      for (const [id, target] of sshTargets) {
        yield* FiberMap.run(workers, id, refreshSsh(id, target), { onlyIfMissing: true });
        const url = sshUrls.get(id);
        if (url !== undefined) targets.set(id, url);
      }
      yield* addWslTargets(targets);
    }
    for (const [id, forward] of active) {
      if (forward.host === host && targets.get(id)?.href === forward.target) continue;
      active.delete(id);
      forward.close();
    }
    if (host !== undefined) {
      for (const [id, url] of targets) {
        if (!active.has(id)) {
          yield* publish(id, url, host).pipe(Effect.tapError(Effect.logWarning), Effect.ignore);
        }
      }
    }
    const next = [...active.values()];
    if (next.length !== previous.length || next.some((entry, index) => entry !== previous[index])) {
      yield* SubscriptionRef.set(
        published,
        next.map(({ environmentId, url }) => ({ environmentId, url })),
      );
    }
  });

  return DesktopLanForwards.of({
    run: reconcile().pipe(
      Effect.ignore({ log: true }),
      Effect.repeat(Schedule.spaced("2 seconds")),
      Effect.asVoid,
    ),
    list: SubscriptionRef.get(published),
    changes: SubscriptionRef.changes(published),
    androidUpdateAddress: Effect.sync(() => updateListener?.url ?? null),
  });
});

export const layer = (androidUpdate: DesktopAndroidUpdate.PublishedAndroidUpdate | null = null) =>
  Layer.effect(DesktopLanForwards, make(androidUpdate));
