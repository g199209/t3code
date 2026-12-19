// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch-in-effect -- The fixture exercises real HTTP and WebSocket traffic over TCP.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { listen } from "./DesktopLanSocket.ts";

it.live("forwards HTTP and upgrades on one port, then releases it with the listener", () =>
  Effect.gen(function* () {
    const upstream = NodeHttp.createServer((request, response) => {
      response.end(request.url);
    });
    upstream.on("upgrade", (request, socket) => {
      const accept = NodeCrypto.createHash("sha1")
        .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.once("data", () => socket.end(Buffer.from([0x88, 2, 0x03, 0xe8])));
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Connection: Upgrade\r\nUpgrade: websocket\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      socket.write(Buffer.from([0x81, 2, 0x6f, 0x6b]));
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        upstream.close();
        upstream.closeAllConnections();
      }),
    );
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          upstream.listen(0, "127.0.0.1", resolve);
        }),
    );
    const address = upstream.address();
    if (typeof address !== "object" || address === null) {
      throw new Error("Expected a local upstream address.");
    }
    const target = new URL(`http://127.0.0.1:${address.port}`);
    const port = yield* Effect.scoped(
      Effect.gen(function* () {
        const forward = yield* Effect.acquireRelease(
          listen({ host: "127.0.0.1", port: 0, target }),
          (listener) => Effect.sync(listener.close),
        );
        const url = `127.0.0.1:${forward.port}`;
        const http = yield* Effect.promise(async () => {
          const response = await fetch(`http://${url}/api/test?via=forward`);
          return response.text();
        });
        assert.strictEqual(http, "/api/test?via=forward");
        const websocketMessage = yield* Effect.promise(
          () =>
            new Promise<unknown>((resolve, reject) => {
              const ws = new WebSocket(`ws://${url}/ws`);
              ws.addEventListener("error", reject, { once: true });
              ws.addEventListener(
                "message",
                (event) => {
                  ws.close();
                  resolve(event.data);
                },
                { once: true },
              );
            }),
        );
        assert.strictEqual(websocketMessage, "ok");
        return forward.port;
      }),
    );
    yield* Effect.acquireRelease(listen({ host: "127.0.0.1", port, target }), (listener) =>
      Effect.sync(listener.close),
    );
  }),
);
