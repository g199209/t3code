import { requireOptionalNativeModule } from "expo";
import { fetch } from "expo/fetch";
import * as Schema from "effect/Schema";
import {
  ANDROID_UPDATE_MANIFEST_PATH,
  AndroidUpdateRelease,
  androidUpdateApkPath,
  normalizeAndroidUpdateOrigin,
} from "@t3tools/shared/androidUpdate";

type NativeInstaller = {
  installAndroidUpdate(
    url: string,
    versionCode: number,
    size: number,
    sha256: string,
  ): Promise<"permission-required" | "installer-opened">;
};

const controls = requireOptionalNativeModule<NativeInstaller>("T3NativeControls");
export const canInstallAndroidUpdates = typeof controls?.installAndroidUpdate === "function";
const decodeRelease = Schema.decodeUnknownSync(AndroidUpdateRelease);

export async function checkAndroidUpdate(
  address: string,
  installed: { readonly applicationId: string; readonly versionCode: number },
) {
  const origin = normalizeAndroidUpdateOrigin(address);
  const response = await fetch(`${origin}${ANDROID_UPDATE_MANIFEST_PATH}`, {
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || response.url !== `${origin}${ANDROID_UPDATE_MANIFEST_PATH}`) {
    throw new Error("The Desktop update source did not return a release.");
  }
  const release = decodeRelease(await response.json());
  if (release.applicationId !== installed.applicationId) {
    throw new Error("The available APK has a different Android application ID.");
  }
  return release.versionCode > installed.versionCode ? release : null;
}

export function installAndroidUpdate(origin: string, release: AndroidUpdateRelease) {
  if (!canInstallAndroidUpdates || controls === null) {
    throw new Error("The Android installer is unavailable in this build.");
  }
  return controls.installAndroidUpdate(
    `${normalizeAndroidUpdateOrigin(origin)}${androidUpdateApkPath(release)}`,
    release.versionCode,
    release.size,
    release.sha256,
  );
}
