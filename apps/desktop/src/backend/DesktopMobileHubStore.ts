import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import { decodeDevices, type Device } from "./DesktopMobileHub.ts";

export const makeHubStore = Effect.gen(function* () {
  const clock = yield* Clock.clockWith(Effect.succeed);
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const secrets = yield* ElectronSafeStorage.ElectronSafeStorage;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(environment.stateDir, "desktop-mobile-devices");
  const run = Effect.runPromiseWith(yield* Effect.context<FileSystem.FileSystem | Path.Path>());
  return {
    now: () => clock.currentTimeMillisUnsafe(),
    load: async () => {
      if (!(await run(fs.exists(filePath)))) return [];
      const encrypted = Result.getOrThrow(Base64.decode(await run(fs.readFileString(filePath))));
      return decodeDevices(await run(secrets.decryptString(encrypted)));
    },
    save: async (devices: readonly Device[]) => {
      if (
        !(await run(secrets.isEncryptionAvailable)) ||
        Option.getOrUndefined(await run(secrets.selectedStorageBackend)) === "basic_text"
      )
        throw new Error("Secure storage unavailable");
      const encrypted = await run(secrets.encryptString(JSON.stringify(devices)));
      await run(writeFileStringAtomically({ filePath, contents: Base64.encode(encrypted) }));
    },
  };
});
