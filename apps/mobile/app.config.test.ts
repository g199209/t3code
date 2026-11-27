import { afterEach, expect, it, vi } from "vite-plus/test";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({
    APP_VARIANT: process.env.APP_VARIANT,
    ...(process.env.T3CODE_ANDROID_VERSION_CODE === undefined
      ? {}
      : { T3CODE_ANDROID_VERSION_CODE: process.env.T3CODE_ANDROID_VERSION_CODE }),
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod", ""])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["development", "com.t3tools.t3code.dev"],
  ["preview", "com.t3tools.t3code.preview"],
  ["production", "com.t3tools.t3code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
});

it("keeps HomeLab preview builds free of hosted app links and OTA updates", async () => {
  const config = await loadConfig("preview");
  expect(config.name).toBe("T3 Code");
  expect(config.android?.version).toMatch(/^\d+\.\d+\.\d+-homelab\.[1-9]\d*$/u);
  expect(config.updates).toEqual({ enabled: false, checkAutomatically: "NEVER" });
  expect(config.ios?.associatedDomains).toBeUndefined();
  expect(config.android?.intentFilters).toBeUndefined();
});

it("sets the independent Android version code and installer permission", async () => {
  vi.stubEnv("T3CODE_ANDROID_VERSION_CODE", "29");
  const config = await loadConfig("preview");
  expect(config.android?.versionCode).toBe(29);
  expect(config.android?.permissions).toContain("android.permission.REQUEST_INSTALL_PACKAGES");
});

it("rejects a non-integer Android build number", async () => {
  vi.stubEnv("T3CODE_ANDROID_VERSION_CODE", "2.5");
  await expect(loadConfig("preview")).rejects.toThrow("positive Android build number");
});
