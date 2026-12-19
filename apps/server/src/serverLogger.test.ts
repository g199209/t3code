import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";

import { ExternalLauncherBrowserSpawnError } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Tracer from "effect/Tracer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestConsole from "effect/testing/TestConsole";

import * as ServerConfig from "./config.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ServerLogger from "./serverLogger.ts";
import {
  announceStartupAddress,
  logBrowserAutoOpenUnavailable,
  maybeOpenBrowser,
  openStartupBrowser,
} from "./serverRuntimeStartup.ts";

const layerCollector = (bodies: Array<string>) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        bodies.push(
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
        );
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }));
      }),
    ),
  );

const layerConfig = (overrides: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (config) =>
      ServerConfig.make({
        ...config,
        logLevel: "Info",
        traceTimingEnabled: false,
        traceMaxBytes: 1024,
        traceMaxFiles: 1,
        ...overrides,
      }),
    ),
  ).pipe(
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-server-logger-test-" }).pipe(
        Layer.provide(NodeServices.layer),
        Layer.orDie,
      ),
    ),
  );

const layerExternalLauncher = (
  launchBrowser: ExternalLauncher.ExternalLauncher["Service"]["launchBrowser"],
) =>
  Layer.succeed(
    ExternalLauncher.ExternalLauncher,
    ExternalLauncher.ExternalLauncher.of({
      resolveAvailableEditors: () => Effect.succeed([]),
      resolveFileManagerRevealKind: () => Effect.undefined,
      resolveSettledAvailableEditors: () => Effect.succeed([]),
      resolveSettledFileManagerRevealKind: () => Effect.undefined,
      launchBrowser,
      launchEditor: () => Effect.void,
    }),
  );

/**
 * Runs `program` inside a span so the tracer logger has somewhere to attach an
 * event, then reports both what the collector received and what landed on the span.
 */
const logInSpanThrough = (
  overrides: Partial<ServerConfig.ServerConfig["Service"]>,
  program: Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const bodies: Array<string> = [];
    const spans: Array<Tracer.NativeSpan> = [];
    const layerTracer = Layer.succeed(
      Tracer.Tracer,
      Tracer.make({
        span: (spanOptions) => {
          const span = new Tracer.NativeSpan(spanOptions);
          spans.push(span);
          return span;
        },
      }),
    );
    yield* program.pipe(
      Effect.withSpan("server-logger-test"),
      Effect.provide(
        Layer.mergeAll(
          ServerLogger.layer.pipe(
            Layer.provide(layerConfig(overrides)),
            Layer.provide(layerCollector(bodies)),
          ),
          layerTracer,
        ),
      ),
    );
    return { bodies, spans };
  });

const printedLines = Effect.map(TestConsole.logLines, (lines) =>
  lines.map((line) => (Array.isArray(line) ? line.join(" ") : String(line))),
);

describe("ServerLoggerLive", () => {
  it.effect("exports logged request failures without their connection tickets", () =>
    Effect.gen(function* () {
      const { bodies } = yield* logInSpanThrough(
        { otlpLogsUrl: "https://collector.example.com/v1/logs" },
        Effect.logError(
          Cause.die(
            new Error("RequestParseError (GET /ws?wsTicket=ticket-secret&dpop=proof-secret)"),
          ),
        ),
      );

      const body = bodies.join("\n");
      assert.include(body, "wsTicket=<redacted>&dpop=<redacted>");
      assert.notInclude(body, "ticket-secret");
      assert.notInclude(body, "proof-secret");
    }),
  );

  describe("startup address", () => {
    const pairingToken = "PAIRTOKEN7Q4K9";
    const pairingUrl = `http://localhost:3773/pair#token=${pairingToken}`;
    const address = "http://192.168.1.20:3773/";
    const announce = announceStartupAddress(address).pipe(
      Effect.andThen(logBrowserAutoOpenUnavailable),
    );

    it.effect("prints the address without exporting it to the log collector", () =>
      Effect.gen(function* () {
        const { bodies } = yield* logInSpanThrough(
          { otlpLogsUrl: "https://collector.example.com/v1/logs" },
          announce,
        );

        const body = bodies.join("\n");
        assert.include(body, "T3 Code is ready");
        assert.notInclude(body, address);
        const printed = yield* printedLines;
        assert.isTrue(printed.some((line) => line.includes(`address: ${address}`)));
      }).pipe(Effect.provide(TestConsole.layer)),
    );

    it.effect("prints the address and opens the browser on the server's own URL", () =>
      Effect.gen(function* () {
        const launched: Array<string> = [];
        yield* openStartupBrowser.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerConfig({ host: "localhost", port: 3773 }),
              layerExternalLauncher((target) => Effect.sync(() => void launched.push(target))),
            ),
          ),
        );

        assert.deepStrictEqual(launched, ["http://localhost:3773"]);
        const printed = yield* printedLines;
        assert.isTrue(printed.some((line) => line.includes("address: http://localhost:3773")));
      }).pipe(Effect.provide(TestConsole.layer)),
    );

    it.effect("keeps the token out of traces when the browser fails to open", () =>
      Effect.gen(function* () {
        const failingLaunch = maybeOpenBrowser(pairingUrl).pipe(
          Effect.provide(
            Layer.mergeAll(
              layerConfig({ noBrowser: false }),
              layerExternalLauncher((target) =>
                Effect.fail(
                  new ExternalLauncherBrowserSpawnError({
                    target,
                    command: "xdg-open",
                    args: [target],
                    cause: new Error("spawn xdg-open ENOENT"),
                  }),
                ).pipe(Effect.withSpan("externalLauncher.launchBrowser")),
              ),
            ),
          ),
        );
        const { spans } = yield* logInSpanThrough({}, failingLaunch);

        const recorded = JSON.stringify(
          spans.map((span) => ({
            name: span.name,
            events: span.events.map(([name, , attributes]) => [name, attributes]),
            exit:
              span.status._tag === "Ended" && Exit.isFailure(span.status.exit)
                ? Cause.pretty(span.status.exit.cause)
                : null,
          })),
        );
        assert.include(recorded, "browser auto-open unavailable");
        assert.notInclude(recorded, pairingToken);
      }),
    );
  });
});
