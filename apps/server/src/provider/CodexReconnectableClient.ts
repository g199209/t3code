import type { CodexAppServerClient } from "effect-codex-app-server/client";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

type Client = CodexAppServerClient["Service"];

/** Replace the connection without losing its consumers. In-flight RPCs still fail on the old
 * connection. In particular, requests with an uncertain delivery outcome are never replayed.
 */
export const make = Effect.fn("CodexReconnectableClient.make")(function* <E>(
  open: Effect.Effect<Client, E, Scope.Scope>,
) {
  const scope = yield* Scope.Scope;
  const openConnection = Effect.gen(function* () {
    const connectionScope = yield* Scope.fork(scope);
    const client = yield* Scope.provide(open, connectionScope).pipe(
      Effect.onExit((exit) =>
        Exit.isFailure(exit) ? Scope.close(connectionScope, exit) : Effect.void,
      ),
    );
    return { client, scope: connectionScope };
  });
  let connection = yield* openConnection;
  const registrations: Array<(client: Client) => Effect.Effect<void>> = [];
  const register = (install: (client: Client) => Effect.Effect<void>) =>
    Effect.suspend(() => {
      registrations.push(install);
      return install(connection.client);
    });
  const replace = Effect.fn("CodexReconnectableClient.replace")(function* () {
    yield* Scope.close(connection.scope, Exit.void);
    const next = yield* openConnection;
    yield* Effect.forEach(registrations, (install) => install(next.client), { discard: true });
    connection = next;
  });
  const client: Client = {
    awaitTermination: Effect.suspend(() => connection.client.awaitTermination),
    request: (method, params) => Effect.suspend(() => connection.client.request(method, params)),
    notify: (method, params) => Effect.suspend(() => connection.client.notify(method, params)),
    raw: {
      get notifications() {
        return connection.client.raw.notifications;
      },
      get requests() {
        return connection.client.raw.requests;
      },
      request: (method, params) =>
        Effect.suspend(() => connection.client.raw.request(method, params)),
      notify: (method, params) =>
        Effect.suspend(() => connection.client.raw.notify(method, params)),
      respond: (id, result) => Effect.suspend(() => connection.client.raw.respond(id, result)),
      respondError: (id, error) =>
        Effect.suspend(() => connection.client.raw.respondError(id, error)),
    },
    bufferNotifications: (buffer) =>
      register((client) => client.bufferNotifications?.(buffer) ?? Effect.void),
    replayNotification: (frame) =>
      Effect.suspend(() => connection.client.replayNotification?.(frame) ?? Effect.void),
    filterServerRequests: (accept) =>
      register((client) => client.filterServerRequests?.(accept) ?? Effect.void),
    handleServerRequest: (method, handler) =>
      register((client) => client.handleServerRequest(method, handler)),
    handleServerNotification: (method, handler) =>
      register((client) => client.handleServerNotification(method, handler)),
    handleUnknownServerRequest: (handler) =>
      register((client) => client.handleUnknownServerRequest(handler)),
    handleUnknownServerNotification: (handler) =>
      register((client) => client.handleUnknownServerNotification(handler)),
  };
  return { client, replace };
});
