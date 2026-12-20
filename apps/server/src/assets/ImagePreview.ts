// oxlint-disable effecttsgo/node-builtin-import -- spawns ffmpeg and manages an on-disk preview cache outside Effect services
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as DateTime from "effect/DateTime";

export const IMAGE_PREVIEW_ALLOWED_WIDTHS = [480, 960, 1440] as const;
export type ImagePreviewWidth = (typeof IMAGE_PREVIEW_ALLOWED_WIDTHS)[number];

export const IMAGE_PREVIEW_DEFAULT_WIDTH: ImagePreviewWidth = 1440;
export const IMAGE_PREVIEW_MIN_SOURCE_BYTES = 512 * 1024;
export const IMAGE_PREVIEW_MAX_CACHE_BYTES = 500 * 1024 * 1024;
const IMAGE_PREVIEW_TRANSCODE_TIMEOUT_MS = 30_000;
const FFMPEG_MISSING_BACKOFF_MS = 60_000;

const TRANSCODABLE_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/bmp",
  "image/tiff",
]);

export interface ImagePreviewQuery {
  readonly width: ImagePreviewWidth;
}

export interface ResolvedImagePreview {
  readonly path: string;
  readonly mimeType: "image/webp" | "image/jpeg";
  readonly size: number;
  readonly mtimeMs: number;
  readonly lastModified: string;
  readonly originalSize: number;
}

export interface ResolveImagePreviewInput {
  readonly sourcePath: string;
  readonly mimeType: string | undefined;
  readonly sourceSize: number;
  readonly sourceMtimeMs: number;
  readonly width: ImagePreviewWidth;
  readonly cacheDir: string;
  readonly minSourceBytes?: number;
  readonly maxCacheBytes?: number;
  readonly ffmpegBin?: string;
}

const inFlightPreviews = new Map<string, Promise<ResolvedImagePreview | undefined>>();
let ffmpegMissingUntilMs = 0;

export function parseImagePreviewQuery(
  searchParams: URLSearchParams,
): ImagePreviewQuery | undefined {
  if (searchParams.get("preview") !== "1") {
    return undefined;
  }
  const rawWidth = searchParams.get("w");
  if (rawWidth === null || rawWidth.trim() === "") {
    return { width: IMAGE_PREVIEW_DEFAULT_WIDTH };
  }
  const parsed = Number(rawWidth);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return { width: IMAGE_PREVIEW_DEFAULT_WIDTH };
  }
  for (const allowed of IMAGE_PREVIEW_ALLOWED_WIDTHS) {
    if (parsed <= allowed) {
      return { width: allowed };
    }
  }
  return IMAGE_PREVIEW_ALLOWED_WIDTHS[IMAGE_PREVIEW_ALLOWED_WIDTHS.length - 1] !== undefined
    ? { width: IMAGE_PREVIEW_DEFAULT_WIDTH }
    : { width: 1440 };
}

export function isTranscodableImageMimeType(mimeType: string | undefined): boolean {
  if (!mimeType) return false;
  const normalized = mimeType.split(";", 1)[0]?.trim().toLowerCase();
  return normalized !== undefined && TRANSCODABLE_IMAGE_MIME_TYPES.has(normalized);
}

function previewCacheKey(
  sourcePath: string,
  sourceSize: number,
  sourceMtimeMs: number,
  width: ImagePreviewWidth,
): string {
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify([sourcePath, sourceSize, Math.trunc(sourceMtimeMs), width]))
    .digest("hex");
}

async function statIfNonEmpty(filePath: string): Promise<{ size: number; mtimeMs: number } | null> {
  try {
    const info = await NodeFSP.stat(filePath);
    if (info.isFile() && info.size > 0) {
      return { size: info.size, mtimeMs: info.mtimeMs };
    }
    return null;
  } catch {
    return null;
  }
}

function formatLastModified(mtimeMs: number): string {
  return DateTime.toDateUtc(DateTime.makeUnsafe(mtimeMs)).toUTCString();
}

async function touchBestEffort(filePath: string): Promise<void> {
  const nowSec = DateTime.toEpochMillis(DateTime.nowUnsafe()) / 1000;
  await NodeFSP.utimes(filePath, nowSec, nowSec).catch(() => undefined);
}

function runFfmpeg(
  ffmpegBin: string,
  args: readonly string[],
): Promise<{ readonly ok: true } | { readonly ok: false; readonly missingBinary: boolean }> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      ffmpegBin,
      [...args],
      {
        windowsHide: true,
        timeout: IMAGE_PREVIEW_TRANSCODE_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      },
      (error) => {
        if (!error) {
          resolve({ ok: true });
          return;
        }
        const code = (error as NodeJS.ErrnoException).code;
        resolve({ ok: false, missingBinary: code === "ENOENT" });
      },
    );
  });
}

async function transcodeOneFormat(input: {
  readonly ffmpegBin: string;
  readonly sourcePath: string;
  readonly sourceSize: number;
  readonly width: ImagePreviewWidth;
  readonly cacheDir: string;
  readonly baseKey: string;
  readonly format: "webp" | "jpeg";
}): Promise<
  | { readonly status: "ok"; readonly preview: ResolvedImagePreview }
  | { readonly status: "not-smaller" }
  | { readonly status: "missing-binary" }
  | { readonly status: "failed" }
> {
  const ext = input.format === "webp" ? "webp" : "jpg";
  const mimeType = input.format === "webp" ? "image/webp" : "image/jpeg";
  const finalPath = NodePath.join(input.cacheDir, `${input.baseKey}.${ext}`);
  const unique = `${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`;
  const tmpPath = NodePath.join(input.cacheDir, `.${input.baseKey}.${unique}.tmp.${ext}`);
  const scaleFilter = `scale='min(${input.width},iw)':'min(${input.width},ih)':force_original_aspect_ratio=decrease`;
  const codecArgs =
    input.format === "webp"
      ? ["-c:v", "libwebp", "-quality", "82", "-compression_level", "4"]
      : ["-c:v", "mjpeg", "-q:v", "4"];
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-i",
    input.sourcePath,
    "-frames:v",
    "1",
    "-vf",
    scaleFilter,
    ...codecArgs,
    tmpPath,
  ];

  const result = await runFfmpeg(input.ffmpegBin, args);
  if (!result.ok) {
    await NodeFSP.unlink(tmpPath).catch(() => undefined);
    return result.missingBinary ? { status: "missing-binary" } : { status: "failed" };
  }

  const stat = await statIfNonEmpty(tmpPath);
  if (!stat) {
    await NodeFSP.unlink(tmpPath).catch(() => undefined);
    return { status: "failed" };
  }
  if (stat.size >= input.sourceSize) {
    await NodeFSP.unlink(tmpPath).catch(() => undefined);
    return { status: "not-smaller" };
  }

  try {
    await NodeFSP.rename(tmpPath, finalPath);
  } catch {
    // Another worker may have raced on Windows where rename over an existing file can fail.
    await NodeFSP.unlink(tmpPath).catch(() => undefined);
    const existing = await statIfNonEmpty(finalPath);
    if (!existing) {
      return { status: "failed" };
    }
    return {
      status: "ok",
      preview: {
        path: finalPath,
        mimeType,
        size: existing.size,
        mtimeMs: existing.mtimeMs,
        lastModified: formatLastModified(existing.mtimeMs),
        originalSize: input.sourceSize,
      },
    };
  }

  return {
    status: "ok",
    preview: {
      path: finalPath,
      mimeType,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      lastModified: formatLastModified(stat.mtimeMs),
      originalSize: input.sourceSize,
    },
  };
}

export async function pruneImagePreviewCache(
  cacheDir: string,
  maxCacheBytes: number,
): Promise<void> {
  if (maxCacheBytes <= 0) return;
  let entries: string[];
  try {
    entries = await NodeFSP.readdir(cacheDir);
  } catch {
    return;
  }
  const files: { readonly path: string; readonly size: number; readonly mtimeMs: number }[] = [];
  let totalBytes = 0;
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const filePath = NodePath.join(cacheDir, name);
    const stat = await statIfNonEmpty(filePath);
    if (!stat) continue;
    totalBytes += stat.size;
    files.push({ path: filePath, size: stat.size, mtimeMs: stat.mtimeMs });
  }
  if (totalBytes <= maxCacheBytes) return;
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const file of files) {
    if (totalBytes <= maxCacheBytes) break;
    await NodeFSP.unlink(file.path).catch(() => undefined);
    totalBytes -= file.size;
  }
}

async function resolveImagePreviewUncached(
  input: ResolveImagePreviewInput,
  baseKey: string,
): Promise<ResolvedImagePreview | undefined> {
  const webpPath = NodePath.join(input.cacheDir, `${baseKey}.webp`);
  const existingWebp = await statIfNonEmpty(webpPath);
  if (existingWebp) {
    void touchBestEffort(webpPath);
    return {
      path: webpPath,
      mimeType: "image/webp",
      size: existingWebp.size,
      mtimeMs: existingWebp.mtimeMs,
      lastModified: formatLastModified(existingWebp.mtimeMs),
      originalSize: input.sourceSize,
    };
  }

  const jpegPath = NodePath.join(input.cacheDir, `${baseKey}.jpg`);
  const existingJpeg = await statIfNonEmpty(jpegPath);
  if (existingJpeg) {
    void touchBestEffort(jpegPath);
    return {
      path: jpegPath,
      mimeType: "image/jpeg",
      size: existingJpeg.size,
      mtimeMs: existingJpeg.mtimeMs,
      lastModified: formatLastModified(existingJpeg.mtimeMs),
      originalSize: input.sourceSize,
    };
  }

  const ffmpegBin = input.ffmpegBin ?? "ffmpeg";
  const nowMs = DateTime.toEpochMillis(DateTime.nowUnsafe());
  if (input.ffmpegBin === undefined && nowMs < ffmpegMissingUntilMs) {
    return undefined;
  }

  try {
    await NodeFSP.mkdir(input.cacheDir, { recursive: true });
  } catch {
    return undefined;
  }

  const webpResult = await transcodeOneFormat({
    ffmpegBin,
    sourcePath: input.sourcePath,
    sourceSize: input.sourceSize,
    width: input.width,
    cacheDir: input.cacheDir,
    baseKey,
    format: "webp",
  });
  if (webpResult.status === "ok") {
    void pruneImagePreviewCache(
      input.cacheDir,
      input.maxCacheBytes ?? IMAGE_PREVIEW_MAX_CACHE_BYTES,
    );
    return webpResult.preview;
  }
  if (webpResult.status === "missing-binary") {
    if (input.ffmpegBin === undefined) {
      ffmpegMissingUntilMs =
        DateTime.toEpochMillis(DateTime.nowUnsafe()) + FFMPEG_MISSING_BACKOFF_MS;
    }
    return undefined;
  }
  if (webpResult.status === "not-smaller") {
    return undefined;
  }

  // Fallback to JPEG when libwebp is unavailable in the host ffmpeg build.
  const jpegResult = await transcodeOneFormat({
    ffmpegBin,
    sourcePath: input.sourcePath,
    sourceSize: input.sourceSize,
    width: input.width,
    cacheDir: input.cacheDir,
    baseKey,
    format: "jpeg",
  });
  if (jpegResult.status === "ok") {
    void pruneImagePreviewCache(
      input.cacheDir,
      input.maxCacheBytes ?? IMAGE_PREVIEW_MAX_CACHE_BYTES,
    );
    return jpegResult.preview;
  }
  return undefined;
}

export async function resolveImagePreview(
  input: ResolveImagePreviewInput,
): Promise<ResolvedImagePreview | undefined> {
  if (!isTranscodableImageMimeType(input.mimeType)) {
    return undefined;
  }
  const minSourceBytes = input.minSourceBytes ?? IMAGE_PREVIEW_MIN_SOURCE_BYTES;
  if (input.sourceSize < minSourceBytes) {
    return undefined;
  }
  const baseKey = previewCacheKey(
    input.sourcePath,
    input.sourceSize,
    input.sourceMtimeMs,
    input.width,
  );
  const flightKey = `${input.cacheDir}:${baseKey}`;
  const existing = inFlightPreviews.get(flightKey);
  if (existing) {
    return existing;
  }
  const promise = resolveImagePreviewUncached(input, baseKey).finally(() => {
    inFlightPreviews.delete(flightKey);
  });
  inFlightPreviews.set(flightKey, promise);
  return promise;
}
