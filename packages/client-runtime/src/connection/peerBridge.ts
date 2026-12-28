import {
  PEER_BRIDGE_PATH,
  PeerBridgeOp as Op,
  peerBridgeFrame,
  peerBridgeUrl,
  readPeerBridgeFrame,
} from "@t3tools/contracts/peerLink";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import {
  issueRemoteWebSocketTicket,
  issueRemoteDpopWebSocketTicket,
} from "../authorization/remote.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import { ManagedRelayDpopSigner } from "../relay/managedRelay.ts";
import { makeEnvironmentHttpApiGroupClient } from "../rpc/http.ts";
import type { PreparedConnection } from "./model.ts";

const socketUrl = Effect.fn("peerBridge.socketUrl")(function* (prepared: PreparedConnection) {
  const httpBaseUrl = prepared.httpBaseUrl;
  const endpoint = environmentEndpointUrl(httpBaseUrl, PEER_BRIDGE_PATH);
  const url = new URL(endpoint.replace(/^http/, "ws"));
  const auth = prepared.httpAuthorization;
  if (auth?._tag === "Dpop") {
    const signer = yield* Effect.serviceOption(ManagedRelayDpopSigner);
    if (Option.isNone(signer)) return yield* Effect.never;
    const proof = yield* signer.value.createProof({
      method: "POST",
      url: environmentEndpointUrl(httpBaseUrl, "/api/auth/websocket-ticket/peer"),
      accessToken: auth.accessToken,
    });
    const issued = yield* issueRemoteDpopWebSocketTicket({
      httpBaseUrl,
      accessToken: auth.accessToken,
      dpopProof: proof,
      use: "peer",
    });
    const token = Redacted.value(issued.ticket);
    url.searchParams.set("wsTicket", token);
    url.searchParams.set(
      "dpop",
      yield* signer.value.createProof({ method: "GET", url: endpoint, accessToken: token }),
    );
  } else {
    const issued = auth
      ? yield* issueRemoteWebSocketTicket({ httpBaseUrl, bearerToken: auth.token, use: "peer" })
      : yield* makeEnvironmentHttpApiGroupClient(httpBaseUrl, "auth").pipe(
          Effect.flatMap((client) =>
            client.webSocketTicketFor({ headers: {}, params: { use: "peer" } }),
          ),
          Effect.provideService(FetchHttpClient.RequestInit, { credentials: "include" }),
        );
    url.searchParams.set("wsTicket", Redacted.value(issued.ticket));
  }
  return url.href;
});

type Endpoint = {
  socket: WebSocket;
  channels: Map<number, { other: Endpoint; id: number }>;
};

const send = (to: Endpoint, op: number, channel: number, payload?: string | Uint8Array) => {
  if (to.socket.readyState !== 1) return;
  if (to.socket.bufferedAmount > 8 * 1024 * 1024) return to.socket.close();
  to.socket.send(peerBridgeFrame(op, channel, payload));
};

// One socket per live environment. Servers may select only another registered environment,
// never an arbitrary URL, port or network protocol.
export const makePeerBridge = () => {
  const endpoints = new Map<string, Endpoint>();
  let sequence = 0;
  const publish = () => {
    for (const [key, endpoint] of endpoints) {
      send(endpoint, Op.routes, 0, [...endpoints.keys()].filter((id) => id !== key).join("\n"));
    }
  };
  const closeChannel = (endpoint: Endpoint, id: number) => {
    const peer = endpoint.channels.get(id);
    if (!peer) return;
    endpoint.channels.delete(id);
    peer.other.channels.delete(peer.id);
    send(peer.other, Op.close, peer.id);
  };
  const receive = (endpoint: Endpoint, bytes: Uint8Array) => {
    const frame = readPeerBridgeFrame(bytes);
    if (!frame || frame.channel === 0) return;
    const { op, channel, payload } = frame;
    if (op === Op.open && channel % 2 === 1 && !endpoint.channels.has(channel)) {
      const other = endpoints.get(new TextDecoder().decode(payload));
      if (
        !other ||
        endpoint === other ||
        other.channels.size >= 128 ||
        endpoint.channels.size >= 128
      )
        return send(endpoint, Op.close, channel);
      sequence = (sequence + 2) >>> 0 || 2;
      endpoint.channels.set(channel, { other, id: sequence });
      other.channels.set(sequence, { other: endpoint, id: channel });
      send(other, Op.open, sequence);
    } else if (op === Op.close) closeChannel(endpoint, channel);
    else if (op === Op.data) {
      const peer = endpoint.channels.get(channel);
      if (peer) send(peer.other, Op.data, peer.id, payload);
    }
  };
  return (prepared: PreparedConnection) =>
    Effect.gen(function* () {
      const url = yield* socketUrl(prepared);
      const key = peerBridgeUrl(prepared.environmentId);
      yield* Effect.callback<void>((resume) => {
        const socket = new WebSocket(url);
        const endpoint: Endpoint = { socket, channels: new Map() };
        socket.binaryType = "arraybuffer";
        socket.onopen = () => {
          endpoints.set(key, endpoint);
          publish();
        };
        socket.onmessage = (event) => {
          if (event.data instanceof ArrayBuffer) receive(endpoint, new Uint8Array(event.data));
        };
        const close = () => {
          socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
          for (const id of endpoint.channels.keys()) closeChannel(endpoint, id);
          if (endpoints.get(key) === endpoint) {
            endpoints.delete(key);
            publish();
          }
          socket.close();
        };
        socket.onclose = socket.onerror = () => {
          close();
          resume(Effect.void);
        };
        return Effect.sync(close);
      });
    }).pipe(Effect.ignore, Effect.andThen(Effect.sleep("3 seconds")), Effect.forever);
};
