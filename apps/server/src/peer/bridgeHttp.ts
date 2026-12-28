import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import { PEER_BRIDGE_PATH } from "@t3tools/contracts/peerLink";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerBridge from "./PeerBridge.ts";

export const layer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const bridge = yield* PeerBridge.Bridge;
    const settings = yield* ServerSettings.ServerSettingsService;
    if (
      !bridge ||
      managedCapabilityDenial(settings.managedPolicy, "linkedEnvironments") !== undefined
    )
      return;
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    yield* router.add(
      "GET",
      PEER_BRIDGE_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.headers.upgrade?.toLowerCase() !== "websocket")
          return HttpServerResponse.empty({ status: 400 });
        const session = yield* auth
          .authenticateWebSocketUpgrade(request, "peer")
          .pipe(Effect.orElseSucceed(() => null));
        if (!session?.scopes.includes(AuthAccessWriteScope))
          return HttpServerResponse.empty({ status: 403 });
        const incoming = NodeHttpServerRequest.toIncomingMessage(request);
        delete incoming.headers["sec-websocket-extensions"];
        const run = Effect.scoped(
          Effect.gen(function* () {
            const socket = yield* request.upgrade;
            const reader = yield* socket.reader;
            const writer = yield* socket.writer;
            const queue = yield* Queue.bounded<Uint8Array>(512);
            const client = bridge.join((data) => {
              if (
                incoming.socket.writableLength > 8 * 1024 * 1024 ||
                !Queue.offerUnsafe(queue, data)
              )
                incoming.socket.destroy();
            });
            yield* Effect.addFinalizer(() => Effect.sync(client.close));
            const send = Queue.take(queue).pipe(Effect.flatMap(writer.write));
            const receive = reader.pull.pipe(
              Effect.map((chunks) => {
                for (const chunk of chunks) if (typeof chunk !== "string") client.receive(chunk);
              }),
            );
            return yield* Effect.raceFirst(Effect.forever(send), Effect.forever(receive));
          }),
        );
        yield* Effect.raceFirst(run, sessions.awaitInvalidation(session.sessionId)).pipe(
          Effect.ignore,
        );
        return HttpServerResponse.empty();
      }),
    );
  }),
);
