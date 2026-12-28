import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  assetImageSource,
  isPreviewableImageResource,
  withAssetImagePreviewQuery,
} from "./assetImageSource";

const environmentId = EnvironmentId.make("environment-1");

describe("assetImageSource", () => {
  it("caches an attachment under one key across re-signed URLs", () => {
    const resource = { _tag: "attachment", attachmentId: "thread-1-photo.jpg" } as const;
    const first = assetImageSource(
      environmentId,
      resource,
      "https://host/api/assets/token-a/p.jpg",
    );
    const second = assetImageSource(
      environmentId,
      resource,
      "https://host/api/assets/token-b/p.jpg",
    );

    expect(first.cacheKey).toBeDefined();
    expect(second).toStrictEqual({
      uri: "https://host/api/assets/token-b/p.jpg",
      cacheKey: first.cacheKey,
    });
    expect(
      assetImageSource(EnvironmentId.make("environment-2"), resource, "https://other/p.jpg")
        .cacheKey,
    ).not.toBe(first.cacheKey);
  });

  it("keys host files by the revision the server read, and by URL without one", () => {
    const resource = {
      _tag: "media-file",
      threadId: ThreadId.make("thread-1"),
      path: "docs/shot.png",
    } as const;
    const first = assetImageSource(
      environmentId,
      resource,
      "https://host/api/assets/token-a/shot.png",
      "1:2:5:1000:1000",
    );

    expect(first.cacheKey).toBeDefined();
    expect(
      assetImageSource(
        environmentId,
        resource,
        "https://host/api/assets/token-b/shot.png",
        "1:2:5:1000:1000",
      ),
    ).toStrictEqual({ uri: "https://host/api/assets/token-b/shot.png", cacheKey: first.cacheKey });
    expect(assetImageCacheKey(environmentId, resource, "1:2:5:2000:2000")).not.toBe(first.cacheKey);
    expect(
      assetImageCacheKey(environmentId, { ...resource, path: "docs/other.png" }, "1:2:5:1000:1000"),
    ).not.toBe(first.cacheKey);
    expect(
      assetImageCacheKey(EnvironmentId.make("environment-2"), resource, "1:2:5:1000:1000"),
    ).not.toBe(first.cacheKey);
    expect(
      assetImageSource(
        environmentId,
        { _tag: "draft-workspace-file", cwd: "/repo", path: "logo.png" },
        "https://host/api/assets/token-a/logo.png",
      ),
    ).toStrictEqual({ uri: "https://host/api/assets/token-a/logo.png" });
  });

  it("appends preview query params only to T3 asset URLs and isolates preview cache keys", () => {
    expect(withAssetImagePreviewQuery("https://host/api/assets/token-a/render.png", 1440)).toBe(
      "https://host/api/assets/token-a/render.png?preview=1&w=1440",
    );
    expect(
      withAssetImagePreviewQuery("https://host/api/assets/token-a/render.png?foo=bar", 960),
    ).toBe("https://host/api/assets/token-a/render.png?foo=bar&preview=1&w=960");
    expect(withAssetImagePreviewQuery("https://example.com/render.png", 1440)).toBe(
      "https://example.com/render.png",
    );
    expect(withAssetImagePreviewQuery("file:///cache/render.png", 1440)).toBe(
      "file:///cache/render.png",
    );

    const resource = {
      _tag: "media-file",
      threadId: ThreadId.make("thread-1"),
      path: "renders/hero.png",
    } as const;
    expect(isPreviewableImageResource(resource)).toBe(true);
    expect(isPreviewableImageResource({ ...resource, path: "renders/icon.svg" })).toBe(false);
    expect(isPreviewableImageResource({ ...resource, path: "renders/anim.gif" })).toBe(false);
    expect(isPreviewableImageResource(resource, "image/svg+xml")).toBe(false);

    const originalKey = assetImageCacheKey(environmentId, resource, "rev-1");
    const previewKey = assetImageCacheKey(environmentId, resource, "rev-1", "preview-1440");
    expect(previewKey).toBe(`${originalKey}:preview-1440`);
  });
});
