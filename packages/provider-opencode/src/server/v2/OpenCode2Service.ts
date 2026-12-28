import { Service } from "@opencode/client/effect/service";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { probeOpenCodeBinary } from "../versionProbe.ts";
import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";

const decodeServiceConfig = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ env: Schema.optional(Schema.Record(Schema.String, Schema.String)) }),
  ),
);

export const resolveNativeBinary = Effect.fn("OpenCode2Service.resolveNativeBinary")(function* (
  configuredBinary: string,
  environment: NodeJS.ProcessEnv,
) {
  const home = yield* HostProcess.HomeDirectory;
  if (configuredBinary !== "opencode") return expandHomePath(configuredBinary, home);

  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const homeBinary = path.join(
    home,
    ".opencode",
    "bin",
    (yield* HostProcess.Platform) === "win32" ? "opencode.exe" : "opencode",
  );
  const pathBinary = yield* resolveCommandPath("opencode", { env: environment });
  if (pathBinary === homeBinary) return homeBinary;
  if (!(yield* fileSystem.exists(homeBinary).pipe(Effect.orElseSucceed(() => false)))) {
    return pathBinary ?? configuredBinary;
  }
  if (pathBinary === null) return homeBinary;

  // A prior installer may have left a 1.x executable in the home directory.
  const installed = yield* probeOpenCodeBinary(pathBinary, environment).pipe(Effect.option);
  return Option.getOrUndefined(installed)?.generation === "v2" ? pathBinary : homeBinary;
});

/** The native CLI serializes service startup and publishes the credentials in its registration. */
export const startNativeService = Effect.fn("OpenCode2Service.startNativeService")(function* (
  binaryPath: string,
  environment: NodeJS.ProcessEnv,
) {
  const { ELECTRON_RUN_AS_NODE: _electron, ...env } = environment;
  const executable = binaryPath || "opencode";
  const installed = yield* probeOpenCodeBinary(executable, env);
  if (installed.generation !== "v2") {
    return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
      operation: "server.info",
      detail: `OpenCode 2.x is required to start the native service. '${executable}' reports ${installed.version}.`,
    });
  }
  const launch = yield* (yield* AgentScope).wrap({
    command: executable,
    args: ["service", "start"],
    env,
    name: "opencode-service",
    shared: true,
    survivesRestart: true,
  });
  const command = yield* resolveSpawnCommand(launch.command, launch.args, {
    env,
    bypassNpmShim: true,
  });
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* spawner
    .exitCode(
      ChildProcess.make(command.command, command.args, {
        env: { ...env, ELECTRON_RUN_AS_NODE: undefined },
        shell: command.shell,
        stdout: "ignore",
        stderr: "ignore",
      }),
    )
    .pipe(
      Effect.timeout("30 seconds"),
      Effect.mapError(
        (cause) =>
          new OpenCodeRuntime.OpenCodeRuntimeError({
            operation: "server.info",
            detail: `Could not start the native OpenCode 2 service using '${executable}'.`,
            cause,
          }),
      ),
      Effect.filterOrFail(
        (code) => Number(code) === 0,
        (code) =>
          new OpenCodeRuntime.OpenCodeRuntimeError({
            operation: "server.info",
            detail: `OpenCode 2 service startup using '${executable}' exited with code ${code}.`,
          }),
      ),
    );
});

function isRegisteredService(registeredUrl: string, serverUrl: string): boolean {
  const registered = URL.parse(registeredUrl);
  const configured = URL.parse(serverUrl);
  if (
    registered === null ||
    configured === null ||
    registered.protocol !== configured.protocol ||
    registered.port !== configured.port
  ) {
    return false;
  }
  // A wildcard listener covers only its own address family's loopback; `localhost` could be either.
  return (
    registered.hostname === configured.hostname ||
    (registered.hostname === "0.0.0.0" && configured.hostname === "127.0.0.1") ||
    (registered.hostname === "[::]" && configured.hostname === "[::1]")
  );
}

/**
 * Replaces the way the TUI's restart does, which hands persistent terminals to the new process.
 * `opencode service restart` shuts them down instead.
 */
export const replaceOutdatedService = Effect.fn("OpenCode2Service.replaceOutdatedService")(
  function* (input: {
    readonly binaryPath: string;
    readonly serverUrl: string;
    readonly environment: NodeJS.ProcessEnv;
  }) {
    const { generation, version } = yield* probeOpenCodeBinary(input.binaryPath, input.environment);
    if (generation !== "v2") return;

    const path = yield* Path.Path;
    const fileSystem = yield* FileSystem.FileSystem;
    const home = input.environment.HOME ?? (yield* HostProcess.HomeDirectory);
    const file = path.join(
      input.environment.XDG_STATE_HOME ?? path.join(home, ".local", "state"),
      "opencode",
      "service.json",
    );
    // `Service.incumbent` would send the local service's password to the configured URL, which may
    // be another machine. `discover` only contacts the address in the local registration.
    const service = yield* Service.discover({ file });
    if (service === undefined || !isRegisteredService(service.url, input.serverUrl)) return;

    // Configured variables below can change PATH, which a bare name would then resolve against.
    const executable = yield* resolveCommandPath(input.binaryPath, { env: input.environment });
    if (executable === null) return;
    // A scope of its own keeps the service alive when T3 Code's systemd unit stops.
    const launch = yield* (yield* AgentScope).wrap({
      command: executable,
      args: ["serve", "--service"],
      name: "opencode-service",
      env: input.environment,
      shared: true,
      survivesRestart: true,
    });
    const command = yield* resolveSpawnCommand(launch.command, launch.args, {
      env: input.environment,
      extendEnv: true,
      bypassNpmShim: true,
    });
    // The service spawns without a shell; stopping it first would leave nothing running.
    if (command.shell) {
      return yield* Effect.logWarning("OpenCode service cannot be replaced through a shell shim");
    }

    const config = yield* fileSystem
      .readFileString(
        path.join(
          input.environment.OPENCODE_CONFIG_DIR ??
            path.join(input.environment.XDG_CONFIG_HOME ?? path.join(home, ".config"), "opencode"),
          "service.json",
        ),
      )
      .pipe(Effect.option, Effect.map(Option.flatMap(decodeServiceConfig)));
    // The CLI passes configured variables but never lets them move the registration file.
    const { XDG_STATE_HOME: _state, ...configured } = Option.getOrUndefined(config)?.env ?? {};
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries({ ...input.environment, ...configured })) {
      if (value !== undefined) env[name] = value;
    }

    if ((yield* Service.discover({ file, version })) !== undefined) return;

    // `ensure` with a version would kill every new service whose version never matches the probe,
    // and being interrupted between the stop and the start would leave no service running.
    yield* Service.stop({ file, pty: "handoff" }).pipe(
      Effect.andThen(
        Service.ensure({
          file,
          command: [command.command, ...command.args],
          // T3 Desktop's backend sets this; undefined overrides the inherited value at spawn.
          env: { ...env, ELECTRON_RUN_AS_NODE: undefined } as unknown as Record<string, string>,
        }),
      ),
      Effect.uninterruptible,
    );
  },
);
