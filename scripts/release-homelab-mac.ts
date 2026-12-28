#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { cliArchiveFileName } from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import root from "../package.json" with { type: "json" };
import server from "../apps/server/package.json" with { type: "json" };
import {
  buildDesktopBundles,
  type BundledLinuxRuntimePlatform,
  LINUX_RUNTIME_ARCHIVE_HASH_NAME,
  LINUX_RUNTIME_ARCHIVE_NAME,
  LINUX_RUNTIME_ARCHIVE_PLATFORM_NAME,
  linuxRuntimeArchiveStem,
  parseLinuxRuntimeArchiveMembers,
  parseLinuxRuntimeArchivePlatform,
  preflightMacDesktopBuild,
} from "./build-desktop-artifact.ts";
import { resolveHomeLabSourceVersion } from "./lib/tagged-source-version.ts";

class MacReleaseError extends Schema.TaggedError<MacReleaseError>()("MacReleaseError", {
  message: Schema.String,
}) {}

const pathToRepo = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);

const run = Effect.fn("macRelease.run")(function* (
  command: string,
  args: string[],
  env: Record<string, string> = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const code = yield* spawner.exitCode(
    ChildProcess.make(command, args, {
      stdout: "inherit",
      stderr: "inherit",
      cwd: yield* pathToRepo,
      extendEnv: true,
      env,
    }),
  );
  if (Number(code) !== 0) {
    return yield* new MacReleaseError({ message: `${command} exited with code ${code}` });
  }
});

export const verifyBundledLinuxRuntime = Effect.fn("macRelease.verifyBundledLinuxRuntime")(
  function* (zip: string, runtime: string, platform: BundledLinuxRuntimePlatform) {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const stage = yield* fs.makeTempDirectoryScoped({ prefix: "t3-verify-mac-" });
    // Verify the files Electron actually packaged, including both SSH installer sidecars.
    yield* run("unzip", [
      "-qj",
      zip,
      `*.app/Contents/Resources/${LINUX_RUNTIME_ARCHIVE_NAME}*`,
      "-d",
      stage,
    ]);
    const bundled = path.join(stage, LINUX_RUNTIME_ARCHIVE_NAME);
    const recorded = yield* fs.readFileString(path.join(stage, LINUX_RUNTIME_ARCHIVE_HASH_NAME));
    const target = yield* fs.readFileString(path.join(stage, LINUX_RUNTIME_ARCHIVE_PLATFORM_NAME));
    const digest = yield* spawner.string(ChildProcess.make("shasum", ["-a", "256", runtime]));
    if (target.trim() !== platform || recorded.trim() !== digest.split(" ")[0]) {
      return yield* new MacReleaseError({ message: "Bundled Linux runtime metadata mismatch" });
    }
    yield* run("cmp", [runtime, bundled]);
  },
);

export const releaseHomeLabMac = Effect.fn("releaseHomeLabMac")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const arch = yield* HostProcess.Architecture;
  if ((yield* HostProcess.Platform) !== "darwin" || (arch !== "x64" && arch !== "arm64")) {
    return yield* new MacReleaseError({ message: "Run this release on an arm64 or x64 Mac." });
  }
  const repo = yield* pathToRepo;
  const version = resolveHomeLabSourceVersion(repo, server.version);
  const desktop =
    env.T3_RELEASE_DESKTOP_DIR || path.join(yield* HostProcess.HomeDirectory, "Desktop");
  const archive = path.resolve(env.T3_RELEASE_ARTIFACTS_DIR || "../artifacts/t3code", version);
  const stage = yield* fs.makeTempDirectoryScoped({ prefix: "t3-homelab-mac-" });
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* preflightMacDesktopBuild(arch);
  const supplied = env.T3CODE_DESKTOP_LINUX_RUNTIME;
  const platform = supplied
    ? parseLinuxRuntimeArchivePlatform(path.basename(supplied))
    : "linux-x64";
  if (!platform) {
    return yield* new MacReleaseError({
      message: "Expected t3-<version>-linux-{x64,arm64}.tar.gz",
    });
  }
  const stem = linuxRuntimeArchiveStem(platform === "linux-x64" ? "x64" : "arm64");
  const archiveName = cliArchiveFileName(version, platform);
  const runtime = supplied ? path.resolve(supplied) : path.join(stage, archiveName);
  if (supplied && (path.basename(runtime) !== archiveName || !(yield* fs.exists(runtime)))) {
    return yield* new MacReleaseError({
      message: `Expected an existing ${archiveName}, got ${runtime}`,
    });
  }
  yield* Effect.log(`Building HomeLab ${version} for macOS ${arch} with ${platform}`);
  if (!supplied) {
    yield* run("docker", ["info", "--format", "{{.ServerVersion}}"]);
  }
  yield* buildDesktopBundles(repo, version, true);
  if (!supplied) {
    yield* run("docker", [
      "buildx",
      "build",
      "--platform",
      "linux/amd64",
      "--progress",
      "plain",
      "--file",
      "scripts/homelab-linux.Dockerfile",
      "--build-arg",
      `NODE_VERSION=${root.engines.node}`,
      "--build-arg",
      `APP_VERSION=${version}`,
      "--build-arg",
      "LINUX_ARCH=x64",
      "--build-arg",
      `UBUNTU_IMAGE=${env.T3_RELEASE_UBUNTU_IMAGE || "mirror.gcr.io/library/ubuntu:24.04"}`,
      "--secret",
      "id=registry,env=pnpm_config_registry",
      "--output",
      `type=local,dest=${stage}`,
      ".",
    ]);
  }

  const listing = yield* spawner.string(ChildProcess.make("tar", ["-tzf", runtime]));
  const members = new Set(parseLinuxRuntimeArchiveMembers(listing));
  for (const member of [
    "t3",
    "client/index.html",
    "resource-monitor/t3-resource-monitor",
    "lib/libatomic.so.1",
    "lib/libatomic.so.1.LICENSE",
  ]) {
    if (!members.has(`${stem}/${member}`)) {
      return yield* new MacReleaseError({ message: `Missing ${stem}/${member} in ${runtime}` });
    }
  }
  if (
    !members.has(`${stem}/node_modules/node-pty/prebuilds/${platform}/pty.node`) &&
    !members.has(`${stem}/node_modules/node-pty/build/Release/pty.node`)
  ) {
    return yield* new MacReleaseError({
      message: `Missing node-pty for ${platform} in ${runtime}`,
    });
  }

  yield* run(
    yield* HostProcess.ExecutablePath,
    [
      "scripts/build-desktop-artifact.ts",
      "--platform",
      "mac",
      "--target",
      "dmg",
      "--arch",
      arch,
      "--build-version",
      version,
      "--skip-build",
      "--linux-runtime",
      runtime,
      "--output-dir",
      stage,
      "--verbose",
    ],
    { APP_VERSION: version, T3CODE_DESKTOP_MOCK_UPDATES: "false" },
  );
  const name = `T3-Code-${version}-${arch}`;
  const zip = path.join(stage, `${name}.zip`);
  yield* verifyBundledLinuxRuntime(zip, runtime, platform);
  const publish = Effect.fn("macRelease.publish")(function* (file: string, directory: string) {
    yield* fs.makeDirectory(directory, { recursive: true });
    const temp = yield* fs.makeTempDirectoryScoped({ directory, prefix: ".t3-release-" });
    const destination = path.join(directory, path.basename(file));
    const copy = path.join(temp, path.basename(file));
    yield* fs.copyFile(file, copy);
    yield* fs.rename(copy, destination);
    yield* Effect.log(destination);
  });
  const dmg = path.join(stage, `${name}.dmg`);
  yield* publish(dmg, archive);
  yield* publish(zip, archive);
  yield* publish(dmg, desktop);
});

const command = Command.make("release-homelab-mac", {}, () => releaseHomeLabMac()).pipe(
  Command.withDescription(
    "Build the native Mac DMG and ZIP with a Linux x64 SSH runtime using Docker. Set T3CODE_DESKTOP_LINUX_RUNTIME to reuse a matching x64 or arm64 CLI archive without Docker. Override ~/Desktop and ../artifacts/t3code with T3_RELEASE_DESKTOP_DIR and T3_RELEASE_ARTIFACTS_DIR.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
