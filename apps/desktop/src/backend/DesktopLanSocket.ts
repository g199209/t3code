// @effect-diagnostics nodeBuiltinImport:off - TCP forwarding uses Node socket streams for backpressure and half-close.
import * as NodeNet from "node:net";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

class DesktopLanListenError extends Schema.TaggedError<DesktopLanListenError>()(
  "DesktopLanListenError",
  { host: Schema.String, port: Schema.Number, cause: Schema.Defect() },
) {
  override get message() {
    return `Could not open a LAN listener at ${this.host}:${this.port}.`;
  }
}

export const listen = Effect.fn("DesktopLanSocket.listen")(function* (input: {
  readonly host: string;
  readonly port: number;
  readonly target: URL;
}) {
  return yield* Effect.callback<
    {
      readonly port: number;
      readonly close: () => void;
    },
    DesktopLanListenError
  >((resume, signal) => {
    const clients = new Set<NodeNet.Socket>();
    const server = NodeNet.createServer({ allowHalfOpen: true }, (client) => {
      const upstream = NodeNet.createConnection({
        host: input.target.hostname,
        port: Number(input.target.port),
        allowHalfOpen: true,
      });
      clients.add(client);
      const close = () => {
        clients.delete(client);
        client.destroy();
        upstream.destroy();
      };
      client.on("error", close);
      upstream.on("error", close);
      client.once("close", close);
      upstream.once("close", close);
      client.pipe(upstream);
      upstream.pipe(client);
    });
    const close = () => {
      server.close();
      for (const client of clients) client.destroy();
    };
    const fail = (cause: unknown) =>
      resume(Effect.fail(new DesktopLanListenError({ host: input.host, port: input.port, cause })));
    server.on("error", fail);
    server.listen({ host: input.host, port: input.port, signal }, () => {
      const address = server.address();
      if (typeof address === "object" && address !== null) {
        resume(Effect.succeed({ port: address.port, close }));
      }
    });
    return Effect.sync(close);
  });
});
