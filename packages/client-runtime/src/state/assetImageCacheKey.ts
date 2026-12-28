import { SOURCE_CONTROL_MEDIA_ASSET, type AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { sourceControlClients } from "../sourceControlClients.ts";

/**
 * Signed URLs change on each mint and reconnect, so a URL-keyed cache misses every time.
 * Content that cannot change caches under its identity, and host files under the revision the
 * server read. Anything else stays keyed by URL.
 */
export function assetImageCacheKey(
  environmentId: EnvironmentId,
  resource: AssetResource,
  fileRevision?: string,
  variant?: string,
): string | undefined {
  let baseKey: string | undefined;
  switch (resource._tag) {
    case "attachment":
      baseKey = `t3-attachment:${JSON.stringify([environmentId, resource.attachmentId])}`;
      break;
    case SOURCE_CONTROL_MEDIA_ASSET: {
      const media = sourceControlClients.mediaUrl(resource.url);
      baseKey = media?.immutable
        ? `t3-media:${JSON.stringify([environmentId, media.fetchUrl])}`
        : undefined;
      break;
    }
    case "media-file":
    case "workspace-file":
    case "draft-workspace-file":
      baseKey =
        fileRevision === undefined
          ? undefined
          : `t3-file:${JSON.stringify([
              environmentId,
              resource._tag === "draft-workspace-file" ? resource.cwd : resource.threadId,
              resource.path,
              fileRevision,
            ])}`;
      break;
    // A tool can replace the image at its index, and nothing cheap identifies its bytes.
    default:
      baseKey = undefined;
  }
  if (baseKey === undefined) return undefined;
  return variant ? `${baseKey}:${variant}` : baseKey;
}
