// oxlint-disable effecttsgo/node-builtin-import -- exercises built-in sharp transcoding and filesystem preview caching
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type Sharp from "sharp";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  isTranscodableImageMimeType,
  parseImagePreviewQuery,
  pruneImagePreviewCache,
  resolveImagePreview,
} from "./ImagePreview.ts";

const requireForSharp = NodeModule.createRequire(import.meta.url);

describe("ImagePreview", () => {
  const tempDirs: string[] = [];

  const makeTempDir = async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-img-preview-"));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })),
    );
  });

  it("parses preview query params and snaps width to allowed buckets", () => {
    expect(parseImagePreviewQuery(new URLSearchParams(""))).toBeUndefined();
    expect(parseImagePreviewQuery(new URLSearchParams("preview=0"))).toBeUndefined();
    expect(parseImagePreviewQuery(new URLSearchParams("preview=1"))).toEqual({ width: 1440 });
    expect(parseImagePreviewQuery(new URLSearchParams("preview=1&w=300"))).toEqual({ width: 480 });
    expect(parseImagePreviewQuery(new URLSearchParams("preview=1&w=480"))).toEqual({ width: 480 });
    expect(parseImagePreviewQuery(new URLSearchParams("preview=1&w=700"))).toEqual({ width: 960 });
    expect(parseImagePreviewQuery(new URLSearchParams("preview=1&w=1440"))).toEqual({
      width: 1440,
    });
    expect(parseImagePreviewQuery(new URLSearchParams("preview=1&w=4096"))).toEqual({
      width: 1440,
    });
    expect(parseImagePreviewQuery(new URLSearchParams("preview=1&w=abc"))).toEqual({ width: 1440 });
  });

  it("filters transcodable raster image MIME types", () => {
    expect(isTranscodableImageMimeType("image/png")).toBe(true);
    expect(isTranscodableImageMimeType("IMAGE/JPEG; charset=binary")).toBe(true);
    expect(isTranscodableImageMimeType("image/webp")).toBe(true);
    expect(isTranscodableImageMimeType("image/svg+xml")).toBe(false);
    expect(isTranscodableImageMimeType("image/gif")).toBe(false);
    expect(isTranscodableImageMimeType("application/pdf")).toBe(false);
    expect(isTranscodableImageMimeType(undefined)).toBe(false);
  });

  it("skips small files and falls back cleanly when sharp is unavailable", async () => {
    const dir = await makeTempDir();
    const cacheDir = NodePath.join(dir, "cache");
    const sourcePath = NodePath.join(dir, "small.png");
    await NodeFSP.writeFile(sourcePath, Buffer.alloc(1024, 1));

    const skippedSmall = await resolveImagePreview({
      sourcePath,
      mimeType: "image/png",
      sourceSize: 1024,
      sourceMtimeMs: 1_700_000_000_000,
      width: 1440,
      cacheDir,
    });
    expect(skippedSmall).toBeUndefined();

    const missingSharp = await resolveImagePreview({
      sourcePath,
      mimeType: "image/png",
      sourceSize: 1024 * 1024,
      sourceMtimeMs: 1_700_000_000_000,
      width: 1440,
      cacheDir,
      loadSharp: () => null,
    });
    expect(missingSharp).toBeUndefined();
  });

  it("prunes oldest cached files when cache exceeds maxCacheBytes", async () => {
    const cacheDir = await makeTempDir();
    const oldest = NodePath.join(cacheDir, "a.webp");
    const middle = NodePath.join(cacheDir, "b.webp");
    const newest = NodePath.join(cacheDir, "c.webp");
    await NodeFSP.writeFile(oldest, Buffer.alloc(400));
    await NodeFSP.writeFile(middle, Buffer.alloc(400));
    await NodeFSP.writeFile(newest, Buffer.alloc(400));
    await NodeFSP.utimes(oldest, 1, 1);
    await NodeFSP.utimes(middle, 2, 2);
    await NodeFSP.utimes(newest, 3, 3);

    await pruneImagePreviewCache(cacheDir, 850);

    const remaining = (await NodeFSP.readdir(cacheDir)).sort();
    expect(remaining).toEqual(["b.webp", "c.webp"]);
  });

  it("transcodes a large PNG into a smaller cached WebP preview and deduplicates concurrent requests", async () => {
    const dir = await makeTempDir();
    const cacheDir = NodePath.join(dir, "cache");
    const sourcePath = NodePath.join(dir, "阶段2俯卧倒地.png");
    const sharp = requireForSharp("sharp") as typeof Sharp;

    // Generate a 2400x1600 noisy PNG (~several MB) so WebP downscale is guaranteed much smaller.
    const rawPixels = NodeCrypto.randomBytes(2400 * 1600 * 3);
    await sharp(rawPixels, { raw: { width: 2400, height: 1600, channels: 3 } })
      .png({ compressionLevel: 1 })
      .toFile(sourcePath);
    const stat = await NodeFSP.stat(sourcePath);

    const [first, second] = await Promise.all([
      resolveImagePreview({
        sourcePath,
        mimeType: "image/png",
        sourceSize: stat.size,
        sourceMtimeMs: stat.mtimeMs,
        width: 960,
        cacheDir,
        minSourceBytes: 1,
      }),
      resolveImagePreview({
        sourcePath,
        mimeType: "image/png",
        sourceSize: stat.size,
        sourceMtimeMs: stat.mtimeMs,
        width: 960,
        cacheDir,
        minSourceBytes: 1,
      }),
    ]);

    expect(first).toBeDefined();
    expect(second).toEqual(first);
    expect(first!.mimeType).toBe("image/webp");
    expect(first!.size).toBeLessThan(stat.size);
    expect(first!.originalSize).toBe(stat.size);

    const previewMeta = await sharp(first!.path).metadata();
    expect(previewMeta.format).toBe("webp");
    expect(previewMeta.width).toBe(960);
    expect(previewMeta.height).toBe(640);

    // Second call hits disk cache even without sharp.
    const cached = await resolveImagePreview({
      sourcePath,
      mimeType: "image/png",
      sourceSize: stat.size,
      sourceMtimeMs: stat.mtimeMs,
      width: 960,
      cacheDir,
      minSourceBytes: 1,
      loadSharp: () => null,
    });
    expect(cached?.path).toBe(first!.path);
  });
});
