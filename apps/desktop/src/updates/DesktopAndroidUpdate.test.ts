// oxlint-disable effecttsgo/global-fetch-in-effect -- Exercise the real Desktop HTTP listener.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ANDROID_APK_MIME_TYPE,
  ANDROID_UPDATE_APK_NAME,
  ANDROID_UPDATE_MANIFEST_NAME,
  ANDROID_UPDATE_MANIFEST_PATH,
  ANDROID_UPDATE_RESOURCE_DIRECTORY,
  androidUpdateApkPath,
} from "@t3tools/shared/androidUpdate";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as DesktopAndroidUpdate from "./DesktopAndroidUpdate.ts";

it.live("publishes one explicit APK and releases its LAN listener", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const directory = path.join(root, ANDROID_UPDATE_RESOURCE_DIRECTORY);
    const bytes = "sample APK";
    const release = {
      applicationId: "com.t3tools.t3code.preview",
      versionName: "0.1.14-homelab.2",
      versionCode: 9,
      size: bytes.length,
      sha256: "a".repeat(64),
    };
    expect(yield* DesktopAndroidUpdate.readBundledRelease(root)).toBeNull();
    yield* fs.makeDirectory(directory);
    yield* fs.writeFileString(path.join(directory, ANDROID_UPDATE_APK_NAME), bytes);
    yield* fs.writeFileString(
      path.join(directory, ANDROID_UPDATE_MANIFEST_NAME),
      JSON.stringify(release),
    );
    const publication = yield* DesktopAndroidUpdate.readBundledRelease(root);
    if (publication === null) return yield* Effect.die("Fixture publication is missing.");
    const update = yield* Effect.acquireRelease(
      DesktopAndroidUpdate.listen({ host: "127.0.0.1", port: 0, publication }),
      (listener) => Effect.sync(listener.close),
    );
    yield* Effect.promise(async () => {
      const manifest = await fetch(`${update.url}${ANDROID_UPDATE_MANIFEST_PATH}`);
      expect(manifest.headers.get("Cache-Control")).toBe("no-store");
      expect(await manifest.json()).toEqual(release);
      const download = await fetch(`${update.url}${androidUpdateApkPath(release)}`);
      expect(download.headers.get("Accept-Ranges")).toBe("bytes");
      expect(download.headers.get("Content-Type")).toBe(ANDROID_APK_MIME_TYPE);
      expect(await download.text()).toBe(bytes);
      const resumed = await fetch(`${update.url}${androidUpdateApkPath(release)}`, {
        headers: { Range: "bytes=7-" },
      });
      expect(resumed.status).toBe(206);
      expect(resumed.headers.get("Content-Range")).toBe(`bytes 7-9/${bytes.length}`);
      expect(resumed.headers.get("Content-Length")).toBe("3");
      expect(await resumed.text()).toBe("APK");
      const slice = await fetch(`${update.url}${androidUpdateApkPath(release)}`, {
        headers: { Range: "bytes=0-5" },
      });
      expect(slice.status).toBe(206);
      expect(slice.headers.get("Content-Range")).toBe(`bytes 0-5/${bytes.length}`);
      expect(await slice.text()).toBe("sample");
      const invalidRange = await fetch(`${update.url}${androidUpdateApkPath(release)}`, {
        headers: { Range: `bytes=${bytes.length}-` },
      });
      expect(invalidRange.status).toBe(416);
      expect(invalidRange.headers.get("Content-Range")).toBe(`bytes */${bytes.length}`);
      const unrelated = await fetch(`${update.url}/t3-code.apk`);
      expect(unrelated.status).toBe(404);
      const outdated = await fetch(
        `${update.url}${androidUpdateApkPath({ ...release, sha256: "b".repeat(64) })}`,
      );
      expect(outdated.status).toBe(404);
      const upload = await fetch(`${update.url}${ANDROID_UPDATE_MANIFEST_PATH}`, {
        method: "POST",
      });
      expect(upload.status).toBe(405);
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
