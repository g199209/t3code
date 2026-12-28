import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ImageSource } from "expo-image";

export const MOBILE_IMAGE_PREVIEW_WIDTH = 1440;
export const MOBILE_IMAGE_PREVIEW_CACHE_VARIANT = `preview-${MOBILE_IMAGE_PREVIEW_WIDTH}`;

const NON_PREVIEWABLE_IMAGE_EXTENSION = /\.(?:svg|gif)$/i;
const NON_PREVIEWABLE_IMAGE_MIME_TYPE = /^image\/(?:svg\+xml|gif)(?:$|;)/i;

export function isPreviewableImageResource(resource: AssetResource, mimeType?: string): boolean {
  if (mimeType && NON_PREVIEWABLE_IMAGE_MIME_TYPE.test(mimeType.trim())) {
    return false;
  }
  switch (resource._tag) {
    case "attachment":
      return !NON_PREVIEWABLE_IMAGE_EXTENSION.test(resource.attachmentId);
    case "media-file":
    case "workspace-file":
    case "draft-workspace-file":
      return !NON_PREVIEWABLE_IMAGE_EXTENSION.test(resource.path);
    default:
      return false;
  }
}

/**
 * Appends `?preview=1&w=<width>` to T3 `/api/assets/*` HTTP(S) URLs so the server can serve a
 * cached downscaled WebP/JPEG preview instead of streaming multi-megabyte originals over mobile
 * networks. Non-asset URLs (e.g. `file://`, `data:`, external links) are returned unchanged.
 */
export function withAssetImagePreviewQuery(
  url: string,
  width: 480 | 960 | 1440 = MOBILE_IMAGE_PREVIEW_WIDTH,
): string {
  if (!/^https?:\/\//i.test(url)) return url;
  try {
    const parsed = new URL(url);
    if (!parsed.pathname.includes("/api/assets/")) return url;
    parsed.searchParams.set("preview", "1");
    parsed.searchParams.set("w", String(width));
    return parsed.toString();
  } catch {
    return url;
  }
}

export { assetImageCacheKey };
export function assetImageSource(
  environmentId: EnvironmentId,
  resource: AssetResource,
  uri: string,
  fileRevision?: string,
  variant?: string,
): ImageSource {
  const cacheKey = assetImageCacheKey(environmentId, resource, fileRevision, variant);
  return cacheKey === undefined ? { uri } : { uri, cacheKey };
}
