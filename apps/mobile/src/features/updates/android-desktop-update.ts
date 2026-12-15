import { requireOptionalNativeModule } from "expo";
import { fetch } from "expo/fetch";
import * as Schema from "effect/Schema";
import {
  ANDROID_UPDATE_MANIFEST_PATH,
  AndroidUpdateRelease,
  androidUpdateApkPath,
  normalizeAndroidUpdateOrigin,
} from "@t3tools/shared/androidUpdate";

export type AndroidUpdateDownloadPhase = "idle" | "downloading" | "verifying" | "ready" | "error";

export interface AndroidUpdateDownloadStatus {
  readonly phase: AndroidUpdateDownloadPhase;
  readonly versionName: string | null;
  readonly versionCode: number | null;
  readonly sha256: string | null;
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly errorMessage: string | null;
}

export const IDLE_ANDROID_UPDATE_STATUS: AndroidUpdateDownloadStatus = {
  phase: "idle",
  versionName: null,
  versionCode: null,
  sha256: null,
  downloadedBytes: 0,
  totalBytes: 0,
  errorMessage: null,
};

type NativeInstaller = {
  installAndroidUpdate(
    url: string,
    versionCode: number,
    size: number,
    sha256: string,
    versionName?: string,
  ): Promise<"permission-required" | "downloading" | "installer-opened">;
  getAndroidUpdateStatus?: () => Partial<AndroidUpdateDownloadStatus> | null | undefined;
  cancelAndroidUpdate?: () => void;
  installReadyAndroidUpdate?: () => Promise<"permission-required" | "installer-opened">;
  addListener?: (
    event: "androidUpdateStatusChange",
    listener: (status: Partial<AndroidUpdateDownloadStatus>) => void,
  ) => { remove(): void };
};

const controls = requireOptionalNativeModule<NativeInstaller>("T3NativeControls");
export const canInstallAndroidUpdates = typeof controls?.installAndroidUpdate === "function";
const decodeRelease = Schema.decodeUnknownSync(AndroidUpdateRelease);

function normalizeDownloadStatus(
  raw: Partial<AndroidUpdateDownloadStatus> | null | undefined,
): AndroidUpdateDownloadStatus {
  if (!raw || typeof raw !== "object") return IDLE_ANDROID_UPDATE_STATUS;
  const phase =
    raw.phase === "downloading" ||
    raw.phase === "verifying" ||
    raw.phase === "ready" ||
    raw.phase === "error"
      ? raw.phase
      : "idle";
  return {
    phase,
    versionName: typeof raw.versionName === "string" ? raw.versionName : null,
    versionCode:
      typeof raw.versionCode === "number" && Number.isFinite(raw.versionCode)
        ? raw.versionCode
        : null,
    sha256: typeof raw.sha256 === "string" ? raw.sha256 : null,
    downloadedBytes:
      typeof raw.downloadedBytes === "number" && Number.isFinite(raw.downloadedBytes)
        ? Math.max(0, raw.downloadedBytes)
        : 0,
    totalBytes:
      typeof raw.totalBytes === "number" && Number.isFinite(raw.totalBytes)
        ? Math.max(0, raw.totalBytes)
        : 0,
    errorMessage: typeof raw.errorMessage === "string" ? raw.errorMessage : null,
  };
}

export function getAndroidUpdateStatus(): AndroidUpdateDownloadStatus {
  if (typeof controls?.getAndroidUpdateStatus !== "function") {
    return IDLE_ANDROID_UPDATE_STATUS;
  }
  return normalizeDownloadStatus(controls.getAndroidUpdateStatus());
}

export function subscribeAndroidUpdateStatus(
  listener: (status: AndroidUpdateDownloadStatus) => void,
): () => void {
  if (typeof controls?.addListener !== "function") {
    return () => {};
  }
  const subscription = controls.addListener("androidUpdateStatusChange", (event) => {
    listener(normalizeDownloadStatus(event));
  });
  return () => subscription.remove();
}

export function cancelAndroidUpdate(): void {
  controls?.cancelAndroidUpdate?.();
}

export function installReadyAndroidUpdate() {
  if (typeof controls?.installReadyAndroidUpdate !== "function") {
    throw new Error("The Android installer is unavailable in this build.");
  }
  return controls.installReadyAndroidUpdate();
}

export function formatAndroidUpdateProgress(downloadedBytes: number, totalBytes: number): string {
  if (totalBytes <= 0) return "";
  const clamped = Math.min(Math.max(0, downloadedBytes), totalBytes);
  const percent = Math.floor((clamped / totalBytes) * 100);
  const downloadedMb = (clamped / (1024 * 1024)).toFixed(1);
  const totalMb = (totalBytes / (1024 * 1024)).toFixed(1);
  return `${percent}% · ${downloadedMb} / ${totalMb} MB`;
}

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
    release.versionName,
  );
}
