import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { compareSemverVersions } from "./semver.ts";

const decodeRelease = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.String,
      installerPath: Schema.String,
    }),
  ),
);

export const readHomeLabDesktopRelease = Effect.fn("readHomeLabDesktopRelease")(function* (
  homeDirectory: string,
  currentVersion: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const release = yield* fs
    .readFileString(path.join(homeDirectory, ".t3", "homelab-desktop-update.json"))
    .pipe(
      Effect.flatMap(decodeRelease),
      Effect.orElseSucceed(() => null),
    );
  if (
    release === null ||
    !/^\d+\.\d+\.\d+-homelab\.[1-9]\d*$/u.test(release.version) ||
    compareSemverVersions(release.version, currentVersion) <= 0 ||
    !path.isAbsolute(release.installerPath) ||
    path.basename(release.installerPath) !== `T3-Code-${release.version}-x64.exe`
  )
    return null;
  const stat = yield* fs.stat(release.installerPath).pipe(Effect.orElseSucceed(() => null));
  return stat?.type === "File" ? release : null;
});
