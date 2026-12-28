// oxlint-disable-next-line effecttsgo/node-builtin-import -- HTTP CONNECT and TLS sockets require the Node listener.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Undici from "undici";

import {
  isPeerBridgeUrl,
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_STREAM_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
} from "@t3tools/contracts/peerLink";
import type * as PeerBridge from "./PeerBridge.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { loadUndici } from "../outboundHttp.ts";

const host = "peer.invalid";
export const origin = `https://${host}`;
const identityName = "peer-tls-identity";
const Identity = Schema.fromJsonString(Schema.Struct({ cert: Schema.String, key: Schema.String }));

const decodeIdentity = Schema.decodeEffect(Identity);
const encodeIdentity = Schema.encodeEffect(Identity);

export const Certificate = Context.Reference<string | undefined>("t3/peer/PeerTls/Certificate", {
  defaultValue: () => undefined,
});

export const identity = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const existing = yield* store.get(identityName);
  const decode = (bytes: Uint8Array) => decodeIdentity(new TextDecoder().decode(bytes));
  if (Option.isSome(existing)) return yield* decode(existing.value);
  const now = yield* DateTime.now;
  const generated = yield* Effect.tryPromise({
    try: async () => {
      const { generate } = await import("selfsigned");
      const pair = await generate([{ name: "commonName", value: host }], {
        keyType: "ec",
        curve: "P-256",
        algorithm: "sha256",
        notBeforeDate: DateTime.toDateUtc(DateTime.subtract(now, { days: 1 })),
        notAfterDate: DateTime.toDateUtc(DateTime.add(now, { years: 10 })),
        extensions: [
          { name: "basicConstraints", cA: false },
          { name: "subjectAltName", altNames: [{ type: 2, value: host }] },
        ],
      });
      return { cert: pair.cert, key: pair.private };
    },
    catch: (cause) =>
      new ServerSecretStore.SecretStoreSecureError({ resource: identityName, cause }),
  });
  const encoded = yield* encodeIdentity(generated);
  return yield* store.create(identityName, new TextEncoder().encode(encoded)).pipe(
    Effect.as(generated),
    Effect.catchIf(ServerSecretStore.isSecretAlreadyExistsError, (error) =>
      Effect.gen(function* () {
        const stored = yield* store.get(identityName);
        if (Option.isNone(stored)) return yield* error;
        return yield* decode(stored.value);
      }),
    ),
  );
});

// CONNECT terminates locally on the existing listener, including through Desktop TCP forwards.
// The inner HTTP server only dispatches ordinary requests, never another CONNECT or an upgrade.
const peerPaths = new Set([
  "/.well-known/t3/environment",
  "/oauth/mcp/register",
  "/oauth/mcp/decision",
  "/oauth/mcp/token",
  "/oauth/mcp/revoke",
  "/mcp",
  "/api/peer-link/client-pairing",
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_STREAM_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
]);
export const attach = (
  server: NodeHttp.Server,
  pair: typeof Identity.Type,
  bridge?: ReturnType<typeof PeerBridge.make>,
) => {
  const inner = NodeHttp.createServer((request, response) => {
    const path = request.url?.split("?", 1)[0] ?? "";
    if (!peerPaths.has(path) && !/^\/api\/attachments\/upload\/[a-zA-Z0-9_.-]+$/.test(path)) {
      response.writeHead(404).end();
      return;
    }
    server.emit("request", request, response);
  });
  const tls = NodeTls.createServer(
    { ...pair, minVersion: "TLSv1.3", handshakeTimeout: 10000 },
    (socket) => inner.emit("connection", socket),
  );
  tls.on("tlsClientError", (_error, socket) => socket.destroy());
  bridge?.listen((socket) => tls.emit("connection", socket));
  server.on("connect", (request, socket, head) => {
    if (request.url !== `${host}:443` || head.length !== 0) {
      socket.destroy();
      return;
    }
    // HTTP sockets allow half-open writes. A rejected TLS handshake has no HTTP response to finish.
    socket.allowHalfOpen = false;
    socket.on("error", () => socket.destroy());
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    tls.emit("connection", socket);
  });
  server.once("close", () => inner.closeAllConnections());
};

// Peer codes are opaque across clients. Only the authenticated mint carries the trust anchor,
// never the unauthenticated descriptor at an address supplied by the caller.
export const pack = (value: string, cert: string | undefined) =>
  cert === undefined ? value : `t3p1.${Buffer.from(cert).toString("base64url")}.${value}`;

export const unpack = (value: string) => {
  const match = /^t3p1\.([\w-]+)\.(.+)$/.exec(value);
  return match === null
    ? { value, cert: undefined }
    : {
        value: match[2]!,
        cert: Buffer.from(match[1]!, "base64url").toString(),
      };
};

export const makeFetch = (
  url: string,
  cert: string,
  lookup: NodeNet.LookupFunction,
  bridge?: ReturnType<typeof PeerBridge.make>,
) => {
  const undici = loadUndici();
  return (async (input, init) => {
    const dispatcher = isPeerBridgeUrl(url)
      ? new undici.Agent({
          connect: (_options, callback) => {
            const stream = bridge?.open(url);
            if (!stream)
              return callback(new Error("No connected client can reach this peer."), null);
            const tls = NodeTls.connect({
              socket: stream,
              ca: cert,
              servername: host,
              minVersion: "TLSv1.3",
              rejectUnauthorized: true,
            });
            const timedOut = () => tls.destroy(new Error("Peer handshake timed out."));
            tls.setTimeout(10000, timedOut);
            const failed = (error: Error) => {
              tls.off("timeout", timedOut);
              tls.setTimeout(0);
              callback(error, null);
            };
            tls.once("error", failed);
            tls.once("secureConnect", () => {
              tls.off("timeout", timedOut);
              tls.setTimeout(0);
              tls.off("error", failed);
              callback(null, tls);
            });
          },
        })
      : new undici.ProxyAgent({
          uri: url,
          allowH2: false,
          proxyTls: { lookup },
          requestTls: {
            ca: cert,
            servername: host,
            minVersion: "TLSv1.3",
            rejectUnauthorized: true,
          },
        });
    try {
      return await undici.fetch(
        input as Undici.RequestInfo,
        {
          ...init,
          dispatcher,
          redirect: "manual",
        } as Undici.RequestInit,
      );
    } finally {
      // Graceful close lets streaming responses drain.
      void dispatcher.close().catch(() => {});
    }
  }) as typeof globalThis.fetch;
};
