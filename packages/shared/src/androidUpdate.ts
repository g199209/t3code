import * as Schema from "effect/Schema";

export const ANDROID_UPDATE_PORT = 38659;
export const ANDROID_UPDATE_RESOURCE_DIRECTORY = "android-update";
export const ANDROID_UPDATE_APK_NAME = "t3-code.apk";
export const ANDROID_UPDATE_MANIFEST_NAME = "release.json";
export const ANDROID_UPDATE_MANIFEST_PATH = `/android-update/${ANDROID_UPDATE_MANIFEST_NAME}`;
export const ANDROID_APK_MIME_TYPE = "application/vnd.android.package-archive";

export const AndroidUpdateRelease = Schema.Struct({
  applicationId: Schema.NonEmptyString,
  versionName: Schema.NonEmptyString,
  versionCode: Schema.Int.check(Schema.isGreaterThan(0)),
  size: Schema.Int.check(Schema.isGreaterThan(0)),
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
});
export type AndroidUpdateRelease = typeof AndroidUpdateRelease.Type;

export function androidUpdateApkPath(release: AndroidUpdateRelease): string {
  return `/android-update/${release.sha256}.apk`;
}

export function normalizeAndroidUpdateOrigin(input: string): string {
  const text = input.trim();
  const url = new URL(text.includes("://") ? text : `http://${text}`);
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("Enter the HTTP or HTTPS Android update address shown on Desktop.");
  }
  return url.origin;
}
