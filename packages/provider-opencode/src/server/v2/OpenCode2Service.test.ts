import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { expect, vi } from "vite-plus/test";

import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import {
  replaceOutdatedService,
  resolveNativeBinary,
  startNativeService,
} from "./OpenCode2Service.ts";

const service = vi.hoisted(() => ({ discover: vi.fn(), stop: vi.fn(), ensure: vi.fn() }));
vi.mock("@opencode/client/effect/service", () => ({ Service: service }));

const runtimeWithBinaryVersion = (stdout: string) =>
  ({
    runOpenCodeCommand: () => Effect.succeed({ stdout, stderr: "", code: 0 }),
  }) as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];

it.layer(NodeServices.layer)("native OpenCode service executable", (it) => {
  it.effect.each(["1.15.10", "2.4.1"])(
    "chooses between the home install and OpenCode %s on PATH",
    (version) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped();
        const homeBin = path.join(home, ".opencode", "bin");
        const pathBin = path.join(home, "path-bin");
        const windows = (yield* HostProcess.Platform) === "win32";
        const homeBinary = path.join(homeBin, windows ? "opencode.exe" : "opencode");
        const pathBinary = path.join(pathBin, windows ? "opencode.cmd" : "opencode");
        for (const binary of [homeBinary, pathBinary]) {
          yield* fs.makeDirectory(path.dirname(binary), { recursive: true });
          yield* fs.writeFileString(binary, "");
          if (!windows) yield* fs.chmod(binary, 0o755);
        }

        const resolve = (command: string, env: NodeJS.ProcessEnv) =>
          resolveNativeBinary(command, env).pipe(
            Effect.provideService(HostProcess.HomeDirectory, home),
            Effect.provideService(
              OpenCodeRuntime.OpenCodeRuntime,
              runtimeWithBinaryVersion(`opencode v${version}`),
            ),
          );
        expect(path.dirname(yield* resolve("opencode", { PATH: pathBin }))).toBe(
          version === "2.4.1" ? pathBin : homeBin,
        );
        expect(yield* resolve("opencode", { PATH: "" })).toBe(homeBinary);
        expect(yield* resolve("explicit", { PATH: pathBin })).toBe("explicit");
      }),
  );

  it.effect("reports an incompatible CLI before invoking service start", () =>
    Effect.gen(function* () {
      const error = yield* startNativeService("old-opencode", {}).pipe(
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtimeWithBinaryVersion("1.15.10")),
        Effect.flip,
      );
      expect(error.detail).toContain("'old-opencode' reports 1.15.10");
    }),
  );
});

it.layer(NodeServices.layer)("replaceOutdatedService", (it) => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "replaces only this install's 2.x service, keeping its configured env",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped();
        const binDirectory = path.join(home, "bin");
        yield* fileSystem.makeDirectory(binDirectory);
        yield* fileSystem.writeFileString(path.join(binDirectory, "opencode"), "");
        yield* fileSystem.chmod(path.join(binDirectory, "opencode"), 0o755);
        const environment = {
          HOME: home,
          PATH: binDirectory,
          OPENCODE_CONFIG_DIR: home,
          ELECTRON_RUN_AS_NODE: "1",
        };
        yield* fileSystem.writeFileString(
          path.join(home, "service.json"),
          JSON.stringify({ env: { PATH: "/nowhere", XDG_STATE_HOME: "/elsewhere" } }),
        );
        const file = path.join(home, ".local", "state", "opencode", "service.json");
        const run = (binary: string, serverUrl = "http://127.0.0.1:49374") =>
          replaceOutdatedService({
            binaryPath: "opencode",
            serverUrl,
            environment,
          }).pipe(
            Effect.provideService(
              OpenCodeRuntime.OpenCodeRuntime,
              runtimeWithBinaryVersion(binary),
            ),
          );
        service.stop.mockReturnValue(Effect.void);
        service.ensure.mockReturnValue(Effect.void);
        const outdated = (options: { readonly version?: string }) =>
          Effect.succeed(
            options.version === undefined ? { url: "http://0.0.0.0:49374" } : undefined,
          );

        service.discover.mockImplementation(outdated);
        yield* run("opencode v1.18.32");
        expect(service.discover).not.toHaveBeenCalled();

        for (const elsewhere of [
          "http://192.168.1.5:49374",
          "http://127.0.0.1:49999",
          "http://[::1]:49374",
          "http://localhost:49374",
        ]) {
          yield* run("opencode v2.2.5", elsewhere);
        }
        expect(service.discover).toHaveBeenCalledWith({ file });
        service.discover.mockReturnValue(Effect.succeed({ url: "http://0.0.0.0" }));
        yield* run("opencode v2.2.5", "https://127.0.0.1");
        expect(service.ensure).not.toHaveBeenCalled();

        service.discover.mockReturnValue(Effect.undefined);
        yield* run("opencode v2.2.5");
        expect(service.ensure).not.toHaveBeenCalled();

        service.discover.mockReturnValue(Effect.succeed({ url: "http://0.0.0.0:49374" }));
        yield* run("opencode v2.2.5");
        expect(service.stop).not.toHaveBeenCalled();

        service.discover.mockImplementation(outdated);
        yield* run("opencode v2.2.5");
        expect(service.stop).toHaveBeenCalledWith({ file, pty: "handoff" });
        expect(service.ensure).toHaveBeenCalledWith({
          file,
          command: [path.join(binDirectory, "opencode"), "serve", "--service"],
          env: { ...environment, PATH: "/nowhere", ELECTRON_RUN_AS_NODE: undefined },
        });
      }),
  );
});
