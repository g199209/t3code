const MAX_THUMBNAIL_CACHE_ENTRIES = 96;
const SMALL_DATA_URL_MAX_LENGTH = 32_768;

interface ThumbnailCacheEntry {
  readonly url: string;
  readonly isObjectUrl: boolean;
  refs: number;
}

interface ThumbnailBuildResult {
  readonly url: string;
  readonly isObjectUrl: boolean;
  readonly cacheable: boolean;
}

const thumbnailCache = new Map<string, ThumbnailCacheEntry>();
const inflightByKey = new Map<string, Promise<ThumbnailBuildResult>>();

function cacheKey(src: string, maxEdge: number): string {
  return `${src}\0${maxEdge}`;
}

function isNonDownscalableType(name: string, mimeType?: string): boolean {
  const lowerMime = (mimeType ?? "").toLowerCase();
  if (lowerMime === "image/svg+xml" || lowerMime === "image/gif") return true;
  return /\.(?:svg|gif)$/i.test(name);
}

function hasAnimatedWebpChunk(header: Uint8Array): boolean {
  // RIFF....WEBPVP8X....ANIM
  for (let index = 12; index + 3 < header.length; index += 1) {
    if (
      header[index] === 0x41 && // A
      header[index + 1] === 0x4e && // N
      header[index + 2] === 0x49 && // I
      header[index + 3] === 0x4d // M
    ) {
      return true;
    }
  }
  return false;
}

function evictUnusedEntries(): void {
  if (thumbnailCache.size <= MAX_THUMBNAIL_CACHE_ENTRIES) return;
  for (const [key, entry] of thumbnailCache) {
    if (thumbnailCache.size <= MAX_THUMBNAIL_CACHE_ENTRIES) break;
    if (entry.refs > 0) continue;
    thumbnailCache.delete(key);
    if (entry.isObjectUrl) URL.revokeObjectURL(entry.url);
  }
}

async function buildThumbnail(src: string, maxEdge: number): Promise<ThumbnailBuildResult> {
  try {
    const response = await fetch(src);
    if (!response.ok) return { url: src, isObjectUrl: false, cacheable: false };
    const blob = await response.blob();
    const mime = blob.type.toLowerCase();
    if (mime === "image/svg+xml" || mime === "image/gif") {
      return { url: src, isObjectUrl: false, cacheable: true };
    }
    if (mime === "image/webp") {
      const header = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
      if (hasAnimatedWebpChunk(header)) {
        return { url: src, isObjectUrl: false, cacheable: true };
      }
    }

    const bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
    try {
      const longest = Math.max(bitmap.width, bitmap.height);
      if (longest <= maxEdge || bitmap.width <= 0 || bitmap.height <= 0) {
        return { url: src, isObjectUrl: false, cacheable: true };
      }
      const scale = maxEdge / longest;
      const targetWidth = Math.max(1, Math.round(bitmap.width * scale));
      const targetHeight = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = new OffscreenCanvas(targetWidth, targetHeight);
      try {
        const context = canvas.getContext("2d");
        if (!context) return { url: src, isObjectUrl: false, cacheable: false };
        context.imageSmoothingEnabled = true;
        context.imageSmoothingQuality = "high";
        context.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
        const thumbBlob = await canvas
          .convertToBlob({ type: "image/webp", quality: 0.86 })
          .catch(() => canvas.convertToBlob({ type: "image/jpeg", quality: 0.86 }));
        return { url: URL.createObjectURL(thumbBlob), isObjectUrl: true, cacheable: true };
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
    } finally {
      bitmap.close();
    }
  } catch {
    return { url: src, isObjectUrl: false, cacheable: false };
  }
}

export function shouldDownscaleThumbnailSource(input: {
  readonly src: string | undefined;
  readonly name: string;
  readonly mimeType?: string | undefined;
  readonly maxEdge?: number | undefined;
}): boolean {
  if (!input.maxEdge || input.maxEdge <= 0 || !input.src) return false;
  if (isNonDownscalableType(input.name, input.mimeType)) return false;
  if (input.src.startsWith("data:") && input.src.length < SMALL_DATA_URL_MAX_LENGTH) return false;
  return (
    typeof createImageBitmap === "function" &&
    typeof OffscreenCanvas === "function" &&
    typeof URL.createObjectURL === "function"
  );
}

export interface AcquiredImageThumbnail {
  readonly immediateUrl: string | undefined;
  readonly promise?: Promise<string>;
  readonly release: () => void;
}

export function peekImageThumbnail(src: string, maxEdge: number): string | undefined {
  return thumbnailCache.get(cacheKey(src, maxEdge))?.url;
}

export function acquireImageThumbnail(src: string, maxEdge: number): AcquiredImageThumbnail {
  const key = cacheKey(src, maxEdge);
  const cached = thumbnailCache.get(key);
  if (cached) {
    thumbnailCache.delete(key);
    thumbnailCache.set(key, cached);
    cached.refs += 1;
    let released = false;
    return {
      immediateUrl: cached.url,
      release: () => {
        if (released) return;
        released = true;
        cached.refs = Math.max(0, cached.refs - 1);
        evictUnusedEntries();
      },
    };
  }

  let released = false;
  let heldEntry: ThumbnailCacheEntry | null = null;

  let inflight = inflightByKey.get(key);
  if (!inflight) {
    inflight = buildThumbnail(src, maxEdge).finally(() => {
      inflightByKey.delete(key);
    });
    inflightByKey.set(key, inflight);
  }

  const promise = inflight.then((result) => {
    if (!result.cacheable) return result.url;
    let entry = thumbnailCache.get(key);
    if (!entry) {
      entry = { url: result.url, isObjectUrl: result.isObjectUrl, refs: 0 };
      thumbnailCache.set(key, entry);
    } else if (result.isObjectUrl && result.url !== entry.url) {
      URL.revokeObjectURL(result.url);
    }
    if (!released) {
      entry.refs += 1;
      heldEntry = entry;
    }
    evictUnusedEntries();
    return entry.url;
  });

  return {
    immediateUrl: undefined,
    promise,
    release: () => {
      if (released) return;
      released = true;
      if (heldEntry) {
        heldEntry.refs = Math.max(0, heldEntry.refs - 1);
        heldEntry = null;
        evictUnusedEntries();
      }
    },
  };
}
