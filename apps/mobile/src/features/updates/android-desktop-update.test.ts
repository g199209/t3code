import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ANDROID_UPDATE_MANIFEST_PATH, androidUpdateApkPath } from "@t3tools/shared/androidUpdate";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  install: vi.fn(),
  getStatus: vi.fn(),
  cancel: vi.fn(),
  addListener: vi.fn(),
}));
vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({
    installAndroidUpdate: mocks.install,
    getAndroidUpdateStatus: mocks.getStatus,
    cancelAndroidUpdate: mocks.cancel,
    addListener: mocks.addListener,
  }),
}));
vi.mock("expo/fetch", () => ({ fetch: mocks.fetch }));

import {
  cancelAndroidUpdate,
  checkAndroidUpdate,
  formatAndroidUpdateProgress,
  getAndroidUpdateStatus,
  installAndroidUpdate,
  subscribeAndroidUpdateStatus,
} from "./android-desktop-update";

const origin = "http://desk.home:38659";
const manifestUrl = `${origin}${ANDROID_UPDATE_MANIFEST_PATH}`;
const installed = { applicationId: "com.t3tools.t3code.preview", versionCode: 5 };
const release = {
  ...installed,
  versionName: "0.1.13-homelab.1",
  versionCode: 6,
  size: 1024,
  sha256: "a".repeat(64),
};

describe("manual Desktop Android updates", () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
    mocks.install.mockReset();
    mocks.getStatus.mockReset();
    mocks.cancel.mockReset();
    mocks.addListener.mockReset();
  });

  it("only downloads when requested and compares the Android version code", async () => {
    mocks.fetch.mockResolvedValue({ ok: true, url: manifestUrl, json: () => release });
    const available = await checkAndroidUpdate(origin, installed);
    expect(available).toEqual(release);
    expect(mocks.fetch).toHaveBeenCalledWith(
      manifestUrl,
      expect.objectContaining({ credentials: "omit", redirect: "error" }),
    );
    expect(mocks.install).not.toHaveBeenCalled();
    await installAndroidUpdate(origin, release);
    expect(mocks.install).toHaveBeenCalledWith(
      `${origin}${androidUpdateApkPath(release)}`,
      release.versionCode,
      release.size,
      release.sha256,
      release.versionName,
    );
  });

  it("reads, subscribes to, formats, and cancels native download status", () => {
    mocks.getStatus.mockReturnValue({
      phase: "downloading",
      versionName: release.versionName,
      versionCode: release.versionCode,
      sha256: release.sha256,
      downloadedBytes: 5 * 1024 * 1024,
      totalBytes: 10 * 1024 * 1024,
      errorMessage: null,
    });
    expect(getAndroidUpdateStatus()).toEqual({
      phase: "downloading",
      versionName: release.versionName,
      versionCode: release.versionCode,
      sha256: release.sha256,
      downloadedBytes: 5 * 1024 * 1024,
      totalBytes: 10 * 1024 * 1024,
      errorMessage: null,
    });
    expect(formatAndroidUpdateProgress(5 * 1024 * 1024, 10 * 1024 * 1024)).toBe(
      "50% · 5.0 / 10.0 MB",
    );

    const remove = vi.fn();
    let emit: ((event: Record<string, unknown>) => void) | undefined;
    mocks.addListener.mockImplementation((_event, listener) => {
      emit = listener;
      return { remove };
    });
    const observed: Array<ReturnType<typeof getAndroidUpdateStatus>> = [];
    const unsubscribe = subscribeAndroidUpdateStatus((next) => observed.push(next));
    emit?.({
      phase: "ready",
      versionName: release.versionName,
      versionCode: release.versionCode,
      sha256: release.sha256,
      downloadedBytes: release.size,
      totalBytes: release.size,
    });
    expect(observed).toHaveLength(1);
    expect(observed[0]?.phase).toBe("ready");
    unsubscribe();
    expect(remove).toHaveBeenCalledOnce();

    cancelAndroidUpdate();
    expect(mocks.cancel).toHaveBeenCalledOnce();
  });

  it("refuses an older or equal release", async () => {
    mocks.fetch.mockResolvedValue({ ok: true, url: manifestUrl, json: () => release });
    await expect(checkAndroidUpdate(origin, { ...installed, versionCode: 6 })).resolves.toBeNull();
    await expect(checkAndroidUpdate(origin, { ...installed, versionCode: 7 })).resolves.toBeNull();
  });

  it("refuses a different app and a redirected manifest", async () => {
    mocks.fetch.mockResolvedValueOnce({
      ok: true,
      url: manifestUrl,
      json: () => ({ ...release, applicationId: "com.t3tools.t3code" }),
    });
    await expect(checkAndroidUpdate(origin, installed)).rejects.toThrow("application ID");
    mocks.fetch.mockResolvedValueOnce({ ok: true, url: "http://other.home/release.json" });
    await expect(checkAndroidUpdate(origin, installed)).rejects.toThrow("did not return a release");
  });
});
