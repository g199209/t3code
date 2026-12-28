import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

// Only discovery and provisioning use this port. Each T3 connection keeps its own port.
export const MOBILE_HUB_PORT = 38658;
export const HUB_PATH = "/mobile/v1";
export const HUB_PREFIX = "hub1.";
export const HubId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/));
export const HubKey = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/));
export const HubEnvelope = Schema.Struct({
  id: HubId,
  nonce: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{32}$/)),
  body: Schema.String,
});
export type HubEnvelope = typeof HubEnvelope.Type;

export const HubRequest = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("enroll"),
    key: HubKey,
    thumbprint: HubKey,
    name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  }),
  Schema.Struct({
    type: Schema.Literal("sync"),
    time: Schema.Number,
    known: Schema.Array(EnvironmentId),
    ports: Schema.optionalKey(
      Schema.Array(Schema.Struct({ environmentId: EnvironmentId, port: Schema.Int })),
    ),
  }),
]);
export type HubRequest = typeof HubRequest.Type;

export const HubGrant = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
  token: Schema.String,
  expiresIn: Schema.Number,
});
export type HubGrant = typeof HubGrant.Type;
export const HubReply = Schema.Struct({
  type: Schema.Literals(["enrolled", "sync"]),
  grants: Schema.Array(HubGrant),
  removed: Schema.Array(EnvironmentId),
  replaced: Schema.optionalKey(Schema.Array(HubId)),
});
export type HubReply = typeof HubReply.Type;

const decode = (text: string) => Result.getOrThrow(Base64Url.decode(text));
const aad = (id: string, replyTo?: string) =>
  new TextEncoder().encode(`t3-mobile-v1:${id}:${replyTo ? "reply:" + replyTo : "request"}`);

// The QR secret never goes on the wire. Bind each response to its request
// and keep enrollment secrets separate from durable per-device keys.
export function sealHubMessage(
  id: string,
  key: string,
  nonce: Uint8Array,
  value: HubRequest | HubReply,
  replyTo?: string,
): HubEnvelope {
  const cipher = xchacha20poly1305(decode(key), nonce, aad(id, replyTo));
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return { id, nonce: Base64Url.encode(nonce), body: Base64Url.encode(cipher.encrypt(bytes)) };
}

export function openHubMessage(message: HubEnvelope, key: string, replyTo?: string): unknown {
  const cipher = xchacha20poly1305(decode(key), decode(message.nonce), aad(message.id, replyTo));
  return JSON.parse(new TextDecoder().decode(cipher.decrypt(decode(message.body))));
}

const isHubId = Schema.is(HubId);
const isHubKey = Schema.is(HubKey);

export function readHubInvite(url: string) {
  const parsed = new URL(url);
  const token = new URLSearchParams(parsed.hash.slice(1)).get("token");
  if (!token?.startsWith(HUB_PREFIX)) return null;
  const [, id, key, ...extra] = token.split(".");
  if (
    !isHubId(id) ||
    !isHubKey(key) ||
    extra.length ||
    parsed.username ||
    parsed.password ||
    parsed.protocol !== "http:" ||
    parsed.port !== String(MOBILE_HUB_PORT)
  )
    throw new Error("Invalid Desktop Hub QR code.");
  return { origin: parsed.origin, id, key };
}
