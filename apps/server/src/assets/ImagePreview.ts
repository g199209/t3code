// oxlint-disable effecttsgo/node-builtin-import -- loads native sharp addon and manages an on-disk preview cache outside Effect services
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import * as DateTime from "effect/DateTime";
import type Sharp from "sharp";

export const IMAGE_PREVIEW_ALLOWED_WIDTHS = [480, 960, 1440] as const;
export type ImagePreviewWidth = (typeof IMAGE_PREVIEW_ALLOWED_WIDTHS)[number];

export const IMAGE_PREVIEW_DEFAULT_WIDTH: ImagePreviewWidth = 1440;
export const IMAGE_PREVIEW_MIN_SOURCE_BYTES = 512 * 1024;
export const IMAGE_PREVIEW_MAX_SOURCE_BYTES = 100 * 1024 * 1024;
export const IMAGE_PREVIEW_MAX_CACHE_BYTES = 500 * 1024 * 1024;

const TRANSCODABLE_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/tiff",
  "image/avif",
]);

export type SharpFactory = typeof Sharp;

export interface ImagePreviewQuery {
  readonly width: ImagePreviewWidth;
}

export interface ResolvedImagePreview {
  readonly path: string;
  readonly mimeType: "image/webp";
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
  readonly maxSourceBytes?: number;
  readonly maxCacheBytes?: number;
  readonly loadSharp?: () => SharpFactory | null;
}

const requireForSharp = NodeModule.createRequire(import.meta.url);
const inFlightPreviews = new Map<string, Promise<ResolvedImagePreview | undefined>>();
let cachedSharp: SharpFactory | null | undefined;

function loadDefaultSharp(): SharpFactory | null {
  if (cachedSharp !== undefined) return cachedSharp;
  try {
    const loaded = requireForSharp("sharp") as SharpFactory | { readonly default?: SharpFactory };
    const sharpFn = typeof loaded === "function" ? loaded : loaded.default;
    if (typeof sharpFn !== "function") {
      cachedSharp = null;
      return null;
    }
    // Disable libvips file cache so Windows never retains open handles on workspace images.
    sharpFn.cache(false);
    cachedSharp = sharpFn;
    return sharpFn;
  } catch {
    cachedSharp = null;
    return null;
  }
}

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
  return { width: IMAGE_PREVIEW_DEFAULT_WIDTH };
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
  const finalPath = NodePath.join(input.cacheDir, `${baseKey}.webp`);
  const existingWebp = await statIfNonEmpty(finalPath);
  if (existingWebp) {
    void touchBestEffort(finalPath);
    return {
      path: finalPath,
      mimeType: "image/webp",
      size: existingWebp.size,
      mtimeMs: existingWebp.mtimeMs,
      lastModified: formatLastModified(existingWebp.mtimeMs),
      originalSize: input.sourceSize,
    };
  }

  const sharp = (input.loadSharp ?? loadDefaultSharp)();
  if (!sharp) {
    return undefined;
  }

  try {
    await NodeFSP.mkdir(input.cacheDir, { recursive: true });
  } catch {
    return undefined;
  }

  const unique = `${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`;
  const tmpPath = NodePath.join(input.cacheDir, `.${baseKey}.${unique}.tmp.webp`);

  try {
    // Read into a buffer first so libvips never opens workspace paths directly (avoids Windows file locks and non-ASCII path issues).
    const sourceBytes = await NodeFSP.readFile(input.sourcePath);
    await sharp(sourceBytes, { failOn: "none", limitInputPixels: false })
      .rotate()
      .resize({
        width: input.width,
        height: input.width,
        fit: "inside",
        withoutEnlargement: true,
      })
      .webp({ quality: 82, effort: 4 })
      .toFile(tmpPath);
  } catch {
    await NodeFSP.unlink(tmpPath).catch(() => undefined);
    return undefined;
  }

  const stat = await statIfNonEmpty(tmpPath);
  if (!stat || stat.size >= input.sourceSize) {
    await NodeFSP.unlink(tmpPath).catch(() => undefined);
    return undefined;
  }

  try {
    await NodeFSP.rename(tmpPath, finalPath);
  } catch {
    // Another worker may have raced on Windows where rename over an existing file can fail.
    await NodeFSP.unlink(tmpPath).catch(() => undefined);
    const existing = await statIfNonEmpty(finalPath);
    if (!existing) {
      return undefined;
    }
    return {
      path: finalPath,
      mimeType: "image/webp",
      size: existing.size,
      mtimeMs: existing.mtimeMs,
      lastModified: formatLastModified(existing.mtimeMs),
      originalSize: input.sourceSize,
    };
  }

  void pruneImagePreviewCache(input.cacheDir, input.maxCacheBytes ?? IMAGE_PREVIEW_MAX_CACHE_BYTES);
  return {
    path: finalPath,
    mimeType: "image/webp",
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    lastModified: formatLastModified(stat.mtimeMs),
    originalSize: input.sourceSize,
  };
}

export async function resolveImagePreview(
  input: ResolveImagePreviewInput,
): Promise<ResolvedImagePreview | undefined> {
  if (!isTranscodableImageMimeType(input.mimeType)) {
    return undefined;
  }
  const minSourceBytes = input.minSourceBytes ?? IMAGE_PREVIEW_MIN_SOURCE_BYTES;
  const maxSourceBytes = input.maxSourceBytes ?? IMAGE_PREVIEW_MAX_SOURCE_BYTES;
  if (input.sourceSize < minSourceBytes || input.sourceSize > maxSourceBytes) {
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
