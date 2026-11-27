import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ANDROID_UPDATE_MANIFEST_PATH, androidUpdateApkPath } from "@t3tools/shared/androidUpdate";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), install: vi.fn() }));
vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({ installAndroidUpdate: mocks.install }),
}));
vi.mock("expo/fetch", () => ({ fetch: mocks.fetch }));

import { checkAndroidUpdate, installAndroidUpdate } from "./android-desktop-update";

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
    );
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
