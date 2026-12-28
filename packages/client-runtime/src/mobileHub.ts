import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  HUB_PATH,
  HubEnvelope,
  HubId,
  HubKey,
  HubReply,
  readHubInvite,
  sealHubMessage,
  openHubMessage,
  type HubRequest,
} from "@t3tools/shared/mobileHub";
import { msg } from "gt-i18n";
import { MarkedText, translatableMessage } from "./errors/translatable.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { ManagedRelayDpopSigner } from "./relay/managedRelay.ts";
import { EnvironmentRegistry } from "./connection/registry.ts";
import { ConnectionOnboarding } from "./connection/onboarding.ts";
import {
  BearerConnectionProfile,
  BearerConnectionRegistration,
  DpopConnectionCredential,
} from "./connection/catalog.ts";
import { BearerConnectionTarget } from "./connection/model.ts";
import { connectionRoutes } from "./connection/routes.ts";

export const MOBILE_HUB_STORAGE = "t3code.mobile-hubs.v1";
const SavedHub = Schema.Struct({
  origin: Schema.String,
  id: HubId,
  key: HubKey,
  replaces: Schema.optionalKey(Schema.Array(HubId)),
  disabled: Schema.optionalKey(Schema.Array(EnvironmentId)),
});
type SavedHub = typeof SavedHub.Type;
const decodeHubs = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(SavedHub)));
const encodeHubs = Schema.encodeSync(Schema.fromJsonString(Schema.Array(SavedHub)));
const encodeEnvelope = Schema.encodeSync(Schema.fromJsonString(HubEnvelope));
const decodeEnvelope = Schema.decodeUnknownSync(HubEnvelope);
const decodeReply = Schema.decodeUnknownSync(HubReply);
export interface MobileHubPlatform {
  readonly name: string;
  readonly random: (size: number) => Uint8Array;
  readonly read: () => Promise<string | null>;
  readonly write: (value: string) => Promise<void>;
  readonly fetch: typeof globalThis.fetch;
}

class MobileHubError extends Schema.TaggedError<MobileHubError>()("MobileHubError", {
  message: Schema.String,
  i18nMessage: MarkedText,
}) {}
const unavailable = () =>
  new MobileHubError(
    translatableMessage(
      msg("Desktop Hub unavailable or pairing expired. Check the address or scan a new QR code."),
    ),
  );
const storeError = () =>
  new MobileHubError(translatableMessage(msg("Could not access secure storage for Desktop Hub.")));

export function makeMobileHub(platform: MobileHubPlatform) {
  const lock = Semaphore.makeUnsafe(1);
  const load = Effect.tryPromise({
    try: async () => decodeHubs((await platform.read()) ?? "[]"),
    catch: storeError,
  });
  const saveHubs = (hubs: ReadonlyArray<SavedHub>) =>
    Effect.tryPromise({
      try: () => platform.write(encodeHubs(hubs)),
      catch: storeError,
    });
  const exchange = (hub: SavedHub, request: HubRequest) =>
    Effect.tryPromise({
      try: async (signal) => {
        const packet = sealHubMessage(hub.id, hub.key, platform.random(24), request);
        const response = await platform.fetch(hub.origin + HUB_PATH, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          redirect: "error",
          signal,
          body: encodeEnvelope(packet),
        });
        if (!response.ok) throw unavailable();
        const answer = decodeEnvelope(await response.json());
        if (answer.id !== hub.id) throw unavailable();
        const reply = decodeReply(
          openHubMessage(answer, request.type === "enroll" ? request.key : hub.key, packet.nonce),
        );
        if (reply.type !== (request.type === "enroll" ? "enrolled" : "sync")) throw unavailable();
        return reply;
      },
      catch: unavailable,
    }).pipe(Effect.timeout("16 seconds"));

  const syncOne = Effect.fn("MobileHub.syncOne")(function* (hub: SavedHub) {
    const registry = yield* EnvironmentRegistry;
    const entries = yield* SubscriptionRef.get(registry.entries);
    const known: EnvironmentId[] = [];
    const ports: { environmentId: EnvironmentId; port: number }[] = [];
    const replaces = new Set(hub.replaces ?? []);
    const disabled = new Set(hub.disabled ?? []);
    let hubStateChanged = false;

    for (const id of disabled) {
      const entry = entries.get(id);
      if (entry === undefined || entry.enabled) {
        disabled.delete(id);
        hubStateChanged = true;
      }
    }

    for (const [id, entry] of entries) {
      const profile = connectionRoutes(entry).flatMap((route) => {
        const candidate = Option.getOrUndefined(route.profile);
        return candidate?._tag === "BearerConnectionProfile" && candidate.mobileHubId === hub.id
          ? [candidate]
          : [];
      })[0];
      if (!profile) continue;
      // An environment previously disabled by this hub stays omitted from `known` so that if
      // Desktop adds it back later, sync re-issues a grant and re-enables it automatically.
      if (!entry.enabled && disabled.has(id)) continue;
      const state = yield* registry.state(id).pipe(Effect.option);
      if (
        Option.isSome(state) &&
        state.value.phase === "blocked" &&
        state.value.lastFailure?.reason === "authentication" &&
        state.value.lastFailure.failureCause !== "session_revoked"
      )
        continue;
      known.push(id);
      const port = Number(new URL(profile.httpBaseUrl).port);
      if (port && entry.enabled) ports.push({ environmentId: id, port });
    }
    const result = yield* exchange(hub, {
      type: "sync",
      known,
      ports,
      time: yield* Clock.currentTimeMillis,
    });
    const hubIds = new Set([hub.id, ...replaces]);
    for (const id of result.removed) {
      const entry = entries.get(id);
      // Ignore removals on other hubs and preserve local history for a later return.
      if (
        entry?.enabled &&
        connectionRoutes(entry).every((route) => {
          const profile = Option.getOrUndefined(route.profile);
          return (
            profile?._tag === "BearerConnectionProfile" &&
            profile.mobileHubId !== undefined &&
            hubIds.has(profile.mobileHubId)
          );
        })
      ) {
        yield* registry.setEnabled(id, false);
        if (!disabled.has(id)) {
          disabled.add(id);
          hubStateChanged = true;
        }
      }
    }
    for (const grant of result.grants) {
      const { environmentId } = grant;
      const endpoint = new URL(hub.origin);
      endpoint.port = String(grant.port);
      const httpBaseUrl = endpoint.href;
      const existing = entries.get(environmentId);
      const routes = existing ? connectionRoutes(existing) : [];
      const profiles = routes.flatMap((route) => {
        const profile = Option.getOrUndefined(route.profile);
        return profile?._tag === "BearerConnectionProfile" ? [profile] : [];
      });
      const same = profiles.find((p) => p.httpBaseUrl === httpBaseUrl && !p.learned);
      const previous =
        same ??
        profiles.find((p) => p.mobileHubId === hub.id) ??
        profiles.find((p) => p.mobileHubId !== undefined && replaces.has(p.mobileHubId)) ??
        profiles.find((p) => p.authorization === "anonymous" && !p.learned);
      const connectionId = previous?.connectionId ?? `bearer:${environmentId}:${endpoint.origin}`;
      const label = existing?.target.label ?? grant.label;
      const target = new BearerConnectionTarget({ environmentId, connectionId, label });
      const profile = new BearerConnectionProfile({
        environmentId,
        connectionId,
        label,
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace(/^http:/, "ws:"),
        mobileHubId: hub.id,
      });
      yield* registry.register(
        new BearerConnectionRegistration({
          target,
          profile,
          credential: new DpopConnectionCredential({
            accessToken: grant.token,
            expiresAtEpochMs: (yield* Clock.currentTimeMillis) + grant.expiresIn * 1000,
          }),
        }),
      );
      if (disabled.delete(environmentId)) {
        yield* registry.setEnabled(environmentId, true);
        hubStateChanged = true;
      }
      yield* registry.setCompatibility(environmentId, null);
    }
    if (replaces.size > 0) {
      const latestEntries = yield* SubscriptionRef.get(registry.entries);
      const referenced = new Set<string>();
      for (const entry of latestEntries.values()) {
        for (const route of connectionRoutes(entry)) {
          const profile = Option.getOrUndefined(route.profile);
          if (profile?._tag === "BearerConnectionProfile" && profile.mobileHubId !== undefined) {
            referenced.add(profile.mobileHubId);
          }
        }
      }
      for (const oldId of replaces) {
        if (!referenced.has(oldId)) {
          replaces.delete(oldId);
          hubStateChanged = true;
        }
      }
    }
    if (hubStateChanged) {
      const saved = yield* load;
      const nextReplaces = [...replaces];
      const nextDisabled = [...disabled];
      yield* saveHubs(
        saved.map((item) =>
          item.id === hub.id
            ? {
                origin: item.origin,
                id: item.id,
                key: item.key,
                ...(nextReplaces.length > 0 ? { replaces: nextReplaces } : {}),
                ...(nextDisabled.length > 0 ? { disabled: nextDisabled } : {}),
              }
            : item,
        ),
      );
    }
  });
  const sync = Effect.gen(function* () {
    for (const hub of yield* load) yield* syncOne(hub).pipe(Effect.ignore);
  });
  const pair = Effect.fn("MobileHub.pair")(function* (input: {
    pairingUrl: string;
    expectedEnvironmentId?: EnvironmentId;
  }) {
    const invite = yield* Effect.try({
      try: () => readHubInvite(input.pairingUrl),
      catch: () => new MobileHubError(translatableMessage(msg("Invalid pairing URL."))),
    });
    if (!invite) return yield* (yield* ConnectionOnboarding).registerPairing(input);
    if (input.expectedEnvironmentId)
      return yield* new MobileHubError(
        translatableMessage(msg("Scan a Desktop Hub code from Add Environment.")),
      );
    const saved = yield* load;
    const key = Base64Url.encode(platform.random(32));
    const thumbprint = yield* (yield* ManagedRelayDpopSigner).thumbprint;
    const enrolled = yield* exchange(invite, {
      type: "enroll",
      name: platform.name.slice(0, 70) + " · " + invite.id.slice(-6),
      key,
      thumbprint,
    });
    const replacedIds = new Set(enrolled.replaced ?? []);
    const retired = saved.filter((s) => s.origin === invite.origin || replacedIds.has(s.id));
    const replaces = [
      ...new Set([...retired.flatMap((s) => [s.id, ...(s.replaces ?? [])]), ...replacedIds]),
    ].filter((id) => id !== invite.id);
    const disabled = [...new Set(retired.flatMap((s) => s.disabled ?? []))];
    const hub: SavedHub = {
      ...invite,
      key,
      ...(replaces.length > 0 ? { replaces } : {}),
      ...(disabled.length > 0 ? { disabled } : {}),
    };
    yield* saveHubs([
      ...saved.filter((s) => s.origin !== hub.origin && !replacedIds.has(s.id)),
      hub,
    ]);
    // Persist the grant before attempting discovery: offline targets can arrive later.
    yield* syncOne(hub);
  });
  return {
    pair: (input: Parameters<typeof pair>[0]) => pair(input).pipe(lock.withPermits(1)),
    sync: sync.pipe(lock.withPermits(1)),
  };
}

export function watchMobileHub(
  sync: () => Promise<unknown>,
  active: () => boolean,
  onChange: (wake: () => void) => () => void,
) {
  let running = false;
  const wake = () => {
    if (!active() || running) return;
    running = true;
    void sync()
      .catch(() => undefined)
      .finally(() => {
        running = false;
      });
  };
  const unsubscribe = onChange(wake);
  const timer = Effect.runFork(
    Effect.sync(wake).pipe(Effect.repeat(Schedule.spaced("30 seconds"))),
  );
  return () => {
    unsubscribe();
    Effect.runFork(Fiber.interrupt(timer));
  };
}
