// oxlint-disable effecttsgo/node-builtin-import -- exercises real ffmpeg transcoding and filesystem preview caching
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  isTranscodableImageMimeType,
  parseImagePreviewQuery,
  pruneImagePreviewCache,
  resolveImagePreview,
} from "./ImagePreview.ts";

function hasFfmpeg(): boolean {
  const result = NodeChildProcess.spawnSync("ffmpeg", ["-version"], { stdio: "ignore" });
  return result.status === 0;
}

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

  it("skips small files and falls back cleanly when ffmpeg binary is missing", async () => {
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

    const missingBinary = await resolveImagePreview({
      sourcePath,
      mimeType: "image/png",
      sourceSize: 1024 * 1024,
      sourceMtimeMs: 1_700_000_000_000,
      width: 1440,
      cacheDir,
      ffmpegBin: "nonexistent-ffmpeg-binary-for-test",
    });
    expect(missingBinary).toBeUndefined();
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

  it.skipIf(!hasFfmpeg())(
    "transcodes a large PNG into a smaller cached preview and deduplicates concurrent requests",
    async () => {
      const dir = await makeTempDir();
      const cacheDir = NodePath.join(dir, "cache");
      const sourcePath = NodePath.join(dir, "render.png");

      // Generate a 2400x1600 noisy PNG (~several MB) so WebP/JPEG downscale is guaranteed smaller.
      const gen = NodeChildProcess.spawnSync(
        "ffmpeg",
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "testsrc2=size=2400x1600:duration=1:rate=1",
          "-frames:v",
          "1",
          sourcePath,
        ],
        { stdio: "pipe" },
      );
      expect(gen.status).toBe(0);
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
      expect(["image/webp", "image/jpeg"]).toContain(first!.mimeType);
      expect(first!.size).toBeLessThan(stat.size);
      expect(first!.originalSize).toBe(stat.size);

      // Second call hits disk cache even if ffmpeg binary is unavailable.
      const cached = await resolveImagePreview({
        sourcePath,
        mimeType: "image/png",
        sourceSize: stat.size,
        sourceMtimeMs: stat.mtimeMs,
        width: 960,
        cacheDir,
        minSourceBytes: 1,
        ffmpegBin: "nonexistent-ffmpeg-binary-for-test",
      });
      expect(cached?.path).toBe(first!.path);
    },
  );
});
