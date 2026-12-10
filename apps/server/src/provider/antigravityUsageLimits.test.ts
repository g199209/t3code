import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { AntigravitySettings } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  antigravityCliUsageWindows,
  makeAntigravityUsageProbe,
  readAntigravityTokenEmail,
} from "./antigravityUsageLimits.ts";

const SAMPLE_USAGE_STDOUT = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response: "",
  duration_seconds: 0,
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              description: "You have used some of your weekly limit.",
              window: "weekly",
              remaining_fraction: 0.8182181119918823,
              reset_time: "2026-12-03T09:37:26Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              description: "You have used some of your 5-hour limit.",
              window: "5h",
              remaining_fraction: 0.5849005579948425,
              reset_time: "2026-11-27T00:37:26Z",
            },
            {
              id: "gemini-disabled",
              name: "Unmetered",
              window: "weekly",
              remaining_fraction: 1,
              disabled: true,
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
            },
          ],
        },
      ],
    },
  },
});

function makeMockHandle(input: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  readonly onKill?: () => void;
}): ChildProcessSpawner.ChildProcessHandle {
  const encoder = new TextEncoder();
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(42),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(input.exitCode ?? 0)),
    isRunning: Effect.succeed(false),
    kill: () =>
      Effect.sync(() => {
        input.onKill?.();
      }),
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: input.stdout ? Stream.make(encoder.encode(input.stdout)) : Stream.empty,
    stderr: input.stderr ? Stream.make(encoder.encode(input.stderr)) : Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

describe("antigravityCliUsageWindows", () => {
  it("maps agy usage JSON output into native Antigravity windows with pace durations", () => {
    const requestedAt = Date.parse("2026-11-26T21:54:00.000Z");
    const windows = antigravityCliUsageWindows(
      `startup notice\n${SAMPLE_USAGE_STDOUT}\n`,
      requestedAt,
    );
    expect(windows).toEqual([
      {
        id: "gemini-weekly",
        label: "Gemini · Weekly",
        kind: "weekly",
        usedPercent: (1 - 0.8182181119918823) * 100,
        resetsAt: "2026-12-03T09:37:26.000Z",
        windowDurationMins: 10_080,
      },
      {
        id: "gemini-5h",
        label: "Gemini · 5-hour",
        kind: "session",
        usedPercent: (1 - 0.5849005579948425) * 100,
        resetsAt: "2026-11-27T00:37:26.000Z",
        windowDurationMins: 300,
      },
      // Epoch-zero sentinel and omitted reset timestamps on full 100% pools are omitted.
      {
        id: "3p-weekly",
        label: "Claude & GPT (shared) · Weekly",
        kind: "weekly",
        usedPercent: 0,
        windowDurationMins: 10_080,
      },
      {
        id: "3p-5h",
        label: "Claude & GPT (shared) · 5-hour",
        kind: "session",
        usedPercent: 0,
        windowDurationMins: 300,
      },
    ]);
  });

  it("omits rolling full-window reset timestamps on untouched pools", () => {
    const requestedAt = Date.parse("2026-11-26T22:00:00.000Z");
    const stdout = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Argon",
              buckets: [
                {
                  id: "gemini-argon-5h",
                  window: "5h",
                  remaining_fraction: 1,
                  reset_time: "2026-11-27T03:00:00.000Z",
                },
              ],
            },
          ],
        },
      },
    });
    expect(antigravityCliUsageWindows(stdout, requestedAt)).toEqual([
      {
        id: "gemini-argon-5h",
        label: "Gemini Argon · 5-hour",
        kind: "session",
        usedPercent: 0,
        windowDurationMins: 300,
      },
    ]);
  });
});

const makeProfile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const profileDirectory = yield* fs.makeTempDirectoryScoped();
  const acpDirectory = path.join(profileDirectory, "antigravity-acp");
  yield* fs.makeDirectory(acpDirectory);
  yield* fs.writeFileString(path.join(acpDirectory, "antigravity-oauth-token"), "opaque fixture");
  return profileDirectory;
}).pipe(Effect.provide(NodeServices.layer));

const makeTestUsageProbe = Effect.fn("makeTestUsageProbe")(function* (input: {
  readonly authMethod?: AntigravitySettings["authMethod"];
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly version: string | null;
  readonly source?: "managed" | "path";
  readonly platform?: "linux" | "win32";
  readonly spawn: Parameters<typeof ChildProcessSpawner.make>[0];
}) {
  const spawner = ChildProcessSpawner.make(input.spawn);
  return yield* makeAntigravityUsageProbe({
    authMethod: input.authMethod ?? "oauth-personal",
    baseEnv: input.baseEnv ?? {},
    profileDirectory: yield* makeProfile,
    acquireExecutable: Effect.succeed({
      executablePath: input.source === "path" ? "/usr/local/bin/agy" : "/opt/agy",
      source: input.source ?? "managed",
      version: input.version,
      managedVersionDirectory: null,
    }),
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HostProcess.Platform, input.platform ?? "linux"),
      ),
    ),
  );
});

describe("makeAntigravityUsageProbe", () => {
  it.effect("returns unsupported without spawning for API key auth methods", () =>
    Effect.gen(function* () {
      let spawns = 0;
      const probe = yield* makeTestUsageProbe({
        authMethod: "gemini-api-key",
        version: "1.5.22",
        spawn: () => {
          spawns++;
          return Effect.succeed(makeMockHandle({ stdout: SAMPLE_USAGE_STDOUT }));
        },
      });
      const limits = yield* probe;
      expect(limits.unavailable?.reason).toBe("unsupported");
      expect(spawns).toBe(0);
    }),
  );

  it.effect(
    "reads fresh limits via `usage --json` with isolated profile on Linux and Windows",
    () =>
      Effect.gen(function* () {
        for (const testCase of [
          { version: "1.5.22", platform: "linux" as const, nullDevice: "/dev/null" },
          { version: "1.5.27", platform: "win32" as const, nullDevice: "NUL" },
        ]) {
          const calls: Array<{
            readonly args: ReadonlyArray<string>;
            readonly env: Record<string, string | undefined>;
          }> = [];
          const usage = yield* makeTestUsageProbe({
            authMethod: "oauth-personal",
            version: testCase.version,
            platform: testCase.platform,
            baseEnv: {
              PATH: "/usr/bin",
              GEMINI_API_KEY: "secret",
              SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
              SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
              ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9999",
            },
            spawn: (command) => {
              if (command._tag !== "StandardCommand") return Effect.die("Expected StandardCommand");
              calls.push({
                args: command.args.map(String),
                env: (command.options.env ?? {}) as Record<string, string | undefined>,
              });
              return Effect.succeed(makeMockHandle({ stdout: SAMPLE_USAGE_STDOUT }));
            },
          });
          const first = yield* usage;
          expect(first.unavailable).toBeUndefined();
          expect(first.windows.map((w) => w.id)).toEqual([
            "3p-5h",
            "gemini-5h",
            "3p-weekly",
            "gemini-weekly",
          ]);
          expect(calls).toHaveLength(1);
          expect(calls[0]?.args).toEqual(["--log-file", testCase.nullDevice, "usage", "--json"]);
          expect(calls[0]?.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
          const home = calls[0]?.env.HOME;
          expect(home).toBeDefined();
          expect(calls[0]?.env.USERPROFILE).toBe(home);
          expect(calls[0]?.env.GEMINI_HOME).toMatch(/[/\\]\.gemini$/u);
          expect(calls[0]?.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1");
          expect(calls[0]?.env.GEMINI_API_KEY).toBeUndefined();
          expect(calls[0]?.env.SSH_CONNECTION).toBeUndefined();
          expect(calls[0]?.env.SSH_AUTH_SOCK).toBeUndefined();
          expect(calls[0]?.env.ANTIGRAVITY_LS_ADDRESS).toBeUndefined();

          yield* usage;
          expect(calls).toHaveLength(2);
        }
      }),
  );

  it.effect("stops the CLI when it asks for interactive sign-in", () =>
    Effect.gen(function* () {
      let spawns = 0;
      let killed = false;
      const usage = yield* makeTestUsageProbe({
        version: "1.5.27",
        platform: "win32",
        spawn: () => {
          spawns++;
          return Effect.succeed(
            makeMockHandle({
              stderr:
                "Authentication required. Please visit the URL to log in:\nhttps://accounts.google.com/...",
              onKill: () => {
                killed = true;
              },
            }),
          );
        },
      });
      const first = yield* usage;
      expect(killed).toBe(true);
      expect(first.unavailable?.reason).toBe("probeFailed");
      expect(spawns).toBe(1);
    }),
  );

  it.effect("reports signed-out when `usage --json` exits with sign-in prompt on stderr", () =>
    Effect.gen(function* () {
      const usage = yield* makeTestUsageProbe({
        version: "1.5.27",
        spawn: () =>
          Effect.succeed(
            makeMockHandle({
              exitCode: 1,
              stderr:
                "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n",
            }),
          ),
      });
      const limits = yield* usage;
      expect(limits.unavailable).toEqual({
        reason: "probeFailed",
        message: "Sign in to the Antigravity CLI to view usage limits.",
      });
    }),
  );

  it.effect("returns unsupported without spawning usage for CLI versions below 1.5.22", () =>
    Effect.gen(function* () {
      let spawns = 0;
      const usage = yield* makeTestUsageProbe({
        version: "1.5.21",
        spawn: () => {
          spawns++;
          return Effect.succeed(makeMockHandle({ stdout: SAMPLE_USAGE_STDOUT }));
        },
      });
      const limits = yield* usage;
      expect(limits.unavailable).toEqual({
        reason: "unsupported",
        message: "Antigravity CLI 1.5.22 or newer is required to read usage limits.",
      });
      expect(spawns).toBe(0);
    }),
  );

  it.effect(
    "retries transient --version failures and probes PATH binaries via `usage --json`",
    () =>
      Effect.gen(function* () {
        let versionCalls = 0;
        const calls: Array<ReadonlyArray<string>> = [];
        const usage = yield* makeTestUsageProbe({
          authMethod: "oauth-business",
          source: "path",
          version: null,
          spawn: (command) => {
            if (command._tag !== "StandardCommand") return Effect.die("Expected StandardCommand");
            calls.push(command.args.map(String));
            if (command.args[0] === "--version") {
              versionCalls++;
              return versionCalls === 1
                ? Effect.succeed(makeMockHandle({ exitCode: 1, stderr: "transient error" }))
                : Effect.succeed(makeMockHandle({ exitCode: 0, stdout: "1.5.27\n" }));
            }
            return Effect.succeed(makeMockHandle({ stdout: SAMPLE_USAGE_STDOUT }));
          },
        });
        const first = yield* usage;
        expect(first.unavailable?.reason).toBe("probeFailed");
        expect(versionCalls).toBe(1);

        const second = yield* usage;
        expect(second.unavailable).toBeUndefined();
        expect(second.windows).toHaveLength(4);
        expect(versionCalls).toBe(2);
        expect(calls).toEqual([
          ["--version"],
          ["--version"],
          ["--log-file", "/dev/null", "usage", "--json"],
        ]);
      }),
  );

  it.effect(
    "reads id_token_email from OAuth token JSON and ignores non-OAuth or missing files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const acpDirectory = path.join(profileDirectory, "antigravity-acp");
        yield* fs.makeDirectory(acpDirectory, { recursive: true });
        const tokenPath = path.join(acpDirectory, "antigravity-oauth-token");

        expect(
          yield* readAntigravityTokenEmail({ authMethod: "oauth-personal", profileDirectory }),
        ).toBeUndefined();

        yield* fs.writeFileString(
          tokenPath,
          JSON.stringify({
            token: { access_token: "secret" },
            auth_method: "consumer",
            id_token_email: "Main@Example.com",
          }),
        );
        expect(
          yield* readAntigravityTokenEmail({ authMethod: "oauth-personal", profileDirectory }),
        ).toBe("Main@Example.com");
        expect(
          yield* readAntigravityTokenEmail({ authMethod: "oauth-business", profileDirectory }),
        ).toBe("Main@Example.com");
        expect(
          yield* readAntigravityTokenEmail({ authMethod: "gemini-api-key", profileDirectory }),
        ).toBeUndefined();

        yield* fs.writeFileString(tokenPath, "not-json");
        expect(
          yield* readAntigravityTokenEmail({ authMethod: "oauth-personal", profileDirectory }),
        ).toBeUndefined();
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
