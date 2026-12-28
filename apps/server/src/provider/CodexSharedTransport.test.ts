import { assert, it } from "@effect/vitest";

import {
  CodexDaemonCommandError,
  isWindowsElevationDaemonError,
  parseCodexListeningWsUrl,
} from "./CodexSharedTransport.ts";

it("parses the listening WebSocket URL from codex app-server stderr output", () => {
  const output = [
    "2026-12-28T06:42:26.327580Z ERROR codex_app_server: warning",
    "",
    "codex app-server (WebSockets)",
    "  listening on: ws://127.0.0.1:49731",
    "  readyz: http://127.0.0.1:49731/readyz",
    "  healthz: http://127.0.0.1:49731/healthz",
  ].join("\n");
  assert.strictEqual(parseCodexListeningWsUrl(output), "ws://127.0.0.1:49731");
  assert.isUndefined(parseCodexListeningWsUrl("listening on: ws://0.0.0.0:49731"));
  assert.isUndefined(parseCodexListeningWsUrl(""));
});

it("recognizes Windows elevation refusal errors from codex daemon start", () => {
  assert.isTrue(
    isWindowsElevationDaemonError(
      new CodexDaemonCommandError({
        command: "app-server daemon start",
        exitCode: 1,
        detail:
          "Error: start the Windows daemon from a non-elevated terminal; shared clients must not inherit administrator privileges",
      }),
    ),
  );
  assert.isFalse(
    isWindowsElevationDaemonError(
      new CodexDaemonCommandError({
        command: "app-server daemon start",
        exitCode: 1,
        detail: "Error: failed to connect to socket",
      }),
    ),
  );
  assert.isFalse(isWindowsElevationDaemonError({ detail: "non-elevated" }));
});
