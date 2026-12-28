import type {
  DesktopLanForward,
  DesktopMobileHubCommand,
  DesktopMobileHubStatus,
  DesktopSshEnvironmentTarget,
} from "@t3tools/contracts/ipc";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { fetchRemoteEnvironmentDescriptor } from "@t3tools/client-runtime/environment";
import { ConnectionCatalogDocument } from "@t3tools/client-runtime/platform";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts/ipc";
import { MOBILE_HUB_PORT } from "@t3tools/shared/mobileHub";
import * as Hub from "./DesktopMobileHub.ts";
import { ANDROID_UPDATE_PORT } from "@t3tools/shared/androidUpdate";
import { isPrivateNetworkHost, isSharedAddressSpaceHost } from "@t3tools/shared/hostClassification";
import type { makeHubStore } from "./DesktopMobileHubStore.ts";
import type { DesktopLocalEnvironmentAuthError } from "./DesktopLocalEnvironmentAuth.ts";
import * as Clock from "effect/Clock";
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

class MobileHubError extends Schema.TaggedError<MobileHubError>()("MobileHubError", {}) {
  override get message() {
    return "Desktop Hub unavailable. Check network access and secure storage.";
  }
}

export class DesktopLanForwards extends Context.Service<
  DesktopLanForwards,
  {
    readonly run: Effect.Effect<void>;
    readonly list: Effect.Effect<readonly DesktopLanForward[]>;
    readonly changes: Stream.Stream<readonly DesktopLanForward[]>;
    readonly mobileHub: (
      command: DesktopMobileHubCommand,
    ) => Effect.Effect<DesktopMobileHubStatus, MobileHubError>;
    readonly androidUpdateAddress: Effect.Effect<string | null>;
  }
>()("@t3tools/desktop/backend/DesktopLanForwards") {}

type ActiveForward = DesktopLanForward & {
  readonly host: string;
  readonly port: number;
  readonly target: string;
  readonly close: () => void;
};

type MobileOptions = {
  store: Effect.Success<typeof makeHubStore>;
  primaryToken: Effect.Effect<string, DesktopLocalEnvironmentAuthError>;
};

const make = Effect.fn("DesktopLanForwards.make")(function* (
  androidUpdate: DesktopAndroidUpdate.PublishedAndroidUpdate | null,
  mobile?: MobileOptions,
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
  let mobileHost: string | undefined;
  let mobileListener: Awaited<ReturnType<typeof Hub.listenHub>> | undefined;
  let removed: readonly EnvironmentId[] = [];
  let mobileReconcile = Promise.resolve();
  let hubStarted = false;
  let retryAt = 0;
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
      mobileListener?.close();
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
      removed = document.removedEnvironmentIds ?? [];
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
      if (
        saved === undefined &&
        (reserved.has(port) || port === ANDROID_UPDATE_PORT || port === MOBILE_HUB_PORT)
      )
        continue;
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

  // Only use credentials already held by this Desktop, at the matching managed
  // backend or SSH tunnel. A phone cannot supply a target URL or new SSH alias.
  const mobileTargets = Effect.gen(function* () {
    const output: Hub.HubTarget[] = [];
    if (!mobile) return output;
    const saved = yield* catalog.get;
    const doc = Option.isSome(saved) ? yield* CATALOG(saved.value) : undefined;
    const bearer = (connectionId: string) => {
      const credential = doc?.credentials.find((c) => c.connectionId === connectionId)?.credential;
      return credential?._tag === "BearerConnectionCredential" ? credential.token : undefined;
    };
    for (const profile of doc?.profiles ?? []) {
      if (profile._tag !== "SshConnectionProfile" || !sshTargets.has(profile.environmentId))
        continue;
      const url = sshUrls.get(profile.environmentId);
      const forward = active.get(profile.environmentId);
      const token = bearer(profile.connectionId);
      if (
        !url ||
        !token ||
        !forward ||
        forward.target !== url.href ||
        output.some((t) => t.environmentId === profile.environmentId)
      )
        continue;
      if (
        !doc?.targets.some(
          (t) =>
            t._tag === "SshConnectionTarget" &&
            t.connectionId === profile.connectionId &&
            t.environmentId === profile.environmentId,
        )
      )
        continue;
      output.push({
        environmentId: profile.environmentId,
        label: profile.label,
        port: forward.port,
        session: Hub.localSession(url, token),
      });
    }
    if (!(yield* settings.get).localEnvironmentEnabled) return output;
    for (const instance of yield* pool.list) {
      const config = Option.getOrUndefined(yield* instance.currentConfig);
      if (!config || !(yield* instance.snapshot).ready) continue;
      const state = Option.getOrUndefined(yield* descriptor(config.httpBaseUrl));
      if (!state || output.some((t) => t.environmentId === state.environmentId)) continue;
      const port = config.runningDistro
        ? active.get(state.environmentId)?.port
        : config.bootstrap.host === "0.0.0.0" ||
            config.bootstrap.host === "::" ||
            config.bootstrap.host === mobileHost
          ? config.bootstrap.port
          : undefined;
      if (!port) continue;
      const token =
        instance.id === PRIMARY_LOCAL_ENVIRONMENT_ID
          ? Option.getOrUndefined(
              yield* mobile.primaryToken.pipe(Effect.timeout("3 seconds"), Effect.option),
            )
          : bearer(`local:${instance.id}`);
      if (token)
        output.push({
          environmentId: state.environmentId,
          label: state.label,
          port,
          session: Hub.localSession(config.httpBaseUrl, token, !!config.runningDistro),
        });
    }
    return output;
  });
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  const hub = mobile
    ? Hub.createHub({
        ...mobile.store,
        targets: () => run(mobileTargets),
        removed: () => removed,
      })
    : undefined;
  const reconcileMobile = async () => {
    if (!hub) return;
    if (mobileListener && (mobileListener.host !== mobileHost || !hub.active())) {
      mobileListener.close();
      mobileListener = undefined;
    }
    if (mobileHost && hub.active() && !mobileListener) {
      mobileListener = await Hub.listenHub(mobileHost, hub);
    }
  };
  const updateMobile = () => {
    mobileReconcile = mobileReconcile.then(reconcileMobile, reconcileMobile);
    return mobileReconcile;
  };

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
    mobileHost = host;
    if (hub) {
      const now = yield* Clock.currentTimeMillis;
      yield* Effect.tryPromise({
        try: async () => {
          if (!hubStarted || now >= retryAt) {
            retryAt = now + 15000;
            await hub.retry();
            hubStarted = true;
          }
          await updateMobile();
        },
        catch: () => new MobileHubError(),
      }).pipe(Effect.ignore);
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
    mobileHub: Effect.fn("DesktopLanForwards.mobileHub")((command: DesktopMobileHubCommand) =>
      Effect.tryPromise({
        try: async () => {
          if (!hub) return { available: false, devices: [] };
          const status = await hub.command(mobileHost, command);
          if (command.type !== "status") {
            try {
              await updateMobile();
            } catch (error) {
              if (status.invite)
                await hub.command(mobileHost, { type: "cancel", id: status.invite.id });
              throw error;
            }
          }
          return status;
        },
        catch: () => new MobileHubError(),
      }),
    ),
    androidUpdateAddress: Effect.sync(() => updateListener?.url ?? null),
  });
});

export const layer = (
  androidUpdate: DesktopAndroidUpdate.PublishedAndroidUpdate | null = null,
  mobile?: MobileOptions,
) => Layer.effect(DesktopLanForwards, make(androidUpdate, mobile));
