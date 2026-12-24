import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CLI_RELEASE_BASE_URL_ENV } from "@t3tools/shared/cliRelease";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { resolveDesktopSshCliRunner } from "./DesktopSshEnvironment.ts";

const packagedEnvironment = DesktopEnvironment.DesktopEnvironment.pipe(
  Effect.provide(
    DesktopEnvironment.layer({
      dirname: "/Applications/T3 Code.app/Contents/Resources/app.asar/dist-electron",
      homeDirectory: "/Users/alice",
      platform: "darwin",
      processArch: "arm64",
      appVersion: "0.0.22",
      appPath: "/Applications/T3 Code.app/Contents/Resources/app.asar",
      isPackaged: true,
      resourcesPath: "/Applications/T3 Code.app/Contents/Resources",
      runningUnderArm64Translation: false,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest({})),
      ),
    ),
  ),
);

describe("resolveDesktopSshCliRunner", () => {
  it.effect.each([
    {
      hostPlatform: "win32" as const,
      hostArch: "x64" as const,
      runtimePlatform: "linux-x64" as const,
      archivePath: "C:\\Program Files\\T3 Code\\resources\\linux-runtime.tar.gz",
    },
    {
      hostPlatform: "win32" as const,
      hostArch: "arm64" as const,
      runtimePlatform: "linux-x64" as const,
      archivePath: "C:\\Program Files\\T3 Code\\resources\\linux-runtime.tar.gz",
    },
    {
      hostPlatform: "darwin" as const,
      hostArch: "arm64" as const,
      runtimePlatform: "linux-x64" as const,
      archivePath: "/Applications/T3 Code.app/Contents/Resources/linux-runtime.tar.gz",
    },
    {
      hostPlatform: "darwin" as const,
      hostArch: "arm64" as const,
      runtimePlatform: "linux-arm64" as const,
      archivePath: "/Applications/T3 Code.app/Contents/Resources/linux-runtime.tar.gz",
    },
  ])(
    "uses the bundled $runtimePlatform runtime on $hostPlatform $hostArch",
    ({ hostPlatform, hostArch, runtimePlatform, archivePath }) =>
      Effect.gen(function* () {
        const environment = yield* packagedEnvironment;
        const sha256 = "a".repeat(64);
        const runner = resolveDesktopSshCliRunner(
          { ...environment, platform: hostPlatform, processArch: hostArch },
          {},
          {
            path: archivePath,
            windowsPath: archivePath,
            sha256,
            runtimeId: `sha256-${sha256}`,
            platform: runtimePlatform,
          },
        );
        assert.deepStrictEqual(runner, {
          archiveVersion: "0.0.22",
          allowArchiveDownload: false,
          bundledArchive: { platform: runtimePlatform, path: archivePath, sha256 },
        });
      }),
  );

  it.effect("downloads the runner from an explicitly configured fork mirror", () =>
    Effect.gen(function* () {
      const environment = yield* packagedEnvironment;

      const runner = resolveDesktopSshCliRunner(environment, {
        [CLI_RELEASE_BASE_URL_ENV]: "https://mirror.example.com/t3code",
      });

      assert.deepStrictEqual(runner, {
        archiveVersion: "0.0.22",
        allowArchiveDownload: true,
        releaseBaseUrl: "https://mirror.example.com/t3code",
      });
    }),
  );

  it.effect.each([
    undefined,
    "",
    "https://t3.codes",
    "https://github.com/pingdotgg/t3code/releases/download",
    "https://www.github.com/%70ingdotgg/T3Code/releases/download",
    "https://api.github.com/repos/pingdotgg/t3code/releases",
    "https://mirror.example.com/%",
  ])("requires a preinstalled fork runner for %s", (releaseBaseUrl) =>
    Effect.gen(function* () {
      const environment = yield* packagedEnvironment;
      assert.deepStrictEqual(
        resolveDesktopSshCliRunner(environment, { [CLI_RELEASE_BASE_URL_ENV]: releaseBaseUrl }),
        { archiveVersion: "0.0.22", allowArchiveDownload: false },
      );
    }),
  );
});
