import type { EnvironmentId } from "@t3tools/contracts";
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
const SavedHub = Schema.Struct({ origin: Schema.String, id: HubId, key: HubKey });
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
    for (const [id, entry] of entries) {
      const profile = connectionRoutes(entry).flatMap((route) => {
        const candidate = Option.getOrUndefined(route.profile);
        return candidate?._tag === "BearerConnectionProfile" && candidate.mobileHubId === hub.id
          ? [candidate]
          : [];
      })[0];
      if (!profile) continue;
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
    for (const id of result.removed) {
      const entry = entries.get(id);
      // Ignore removals on other hubs and preserve local history for a later return.
      if (
        entry?.enabled &&
        connectionRoutes(entry).every((route) => {
          const profile = Option.getOrUndefined(route.profile);
          return profile?._tag === "BearerConnectionProfile" && profile.mobileHubId === hub.id;
        })
      )
        yield* registry.setEnabled(id, false);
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
      yield* registry.setCompatibility(environmentId, null);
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
    yield* exchange(invite, {
      type: "enroll",
      name: platform.name.slice(0, 70) + " · " + invite.id.slice(-6),
      key,
      thumbprint,
    });
    const hub = { ...invite, key };
    yield* Effect.tryPromise({
      try: () => platform.write(encodeHubs([...saved.filter((s) => s.origin !== hub.origin), hub])),
      catch: storeError,
    });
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
