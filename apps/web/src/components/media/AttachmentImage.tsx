import { useEffect, useRef, useState, type ComponentProps, type SyntheticEvent } from "react";
import { isHeicImageFile } from "../../lib/imageCompression";
import {
  acquireImageThumbnail,
  peekImageThumbnail,
  shouldDownscaleThumbnailSource,
} from "./imageThumbnailCache";

type AttachmentImageProps = ComponentProps<"img"> & {
  name: string;
  mimeType?: string | undefined;
  allowLargeFile?: boolean;
  thumbnailMaxEdge?: number | undefined;
  onDecodeError?: (cause: unknown) => void;
};

// Keep import expressions outside hooks until React Compiler supports them.
const loadImageDecoder = () => import("../files/decodeImagePreview");

export function AttachmentImage({
  name,
  mimeType,
  allowLargeFile = false,
  thumbnailMaxEdge,
  onDecodeError,
  ...props
}: AttachmentImageProps) {
  const fallback =
    isHeicImageFile({ name, type: mimeType ?? "" }) ||
    /\.tiff?$/i.test(name) ||
    /^image\/tiff$/i.test(mimeType ?? "");
  if (fallback) {
    return (
      <DecodedImage
        key={JSON.stringify([props.src, allowLargeFile])}
        {...props}
        name={name}
        mimeType={mimeType}
        allowLargeFile={allowLargeFile}
        {...(onDecodeError ? { onDecodeError } : {})}
      />
    );
  }
  if (
    thumbnailMaxEdge !== undefined &&
    shouldDownscaleThumbnailSource({ src: props.src, name, mimeType, maxEdge: thumbnailMaxEdge }) &&
    props.src
  ) {
    return (
      <DownscaledThumbnailImage
        key={JSON.stringify([props.src, thumbnailMaxEdge])}
        {...props}
        src={props.src}
        maxEdge={thumbnailMaxEdge}
      />
    );
  }
  return <img {...props} />;
}

function DownscaledThumbnailImage({
  src,
  maxEdge,
  ...props
}: ComponentProps<"img"> & { readonly src: string; readonly maxEdge: number }) {
  const [resolvedUrl, setResolvedUrl] = useState<string | undefined>(() =>
    peekImageThumbnail(src, maxEdge),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leases a downscaled thumbnail blob URL from the LRU cache for the mounted lifetime of this img
  useEffect(() => {
    let active = true;
    const lease = acquireImageThumbnail(src, maxEdge);
    const pending =
      lease.promise ??
      (lease.immediateUrl !== undefined ? Promise.resolve(lease.immediateUrl) : null);
    if (pending !== null) {
      void pending.then((url) => {
        if (active) setResolvedUrl(url);
      });
    }
    return () => {
      active = false;
      lease.release();
    };
  }, [src, maxEdge]);

  if (resolvedUrl === undefined) {
    return <span aria-hidden="true" className={props.className} />;
  }
  return <img {...props} src={resolvedUrl} />;
}

type DecodeAttempt = { readonly controller: AbortController; objectUrl?: string };

function DecodedImage({
  name,
  mimeType,
  src,
  onError,
  allowLargeFile,
  onDecodeError,
  ...props
}: AttachmentImageProps) {
  const [previewUrl, setPreviewUrl] = useState<string>();
  // One decode per mount; the parent keys this component by src.
  const decodeRef = useRef<DecodeAttempt | null>(null);

  // The browser cannot show HEIC or TIFF itself, so its load error starts the decode.
  const decode = (event: SyntheticEvent<HTMLImageElement>) => {
    if (decodeRef.current !== null || !src) return onError?.(event);
    const attempt: DecodeAttempt = { controller: new AbortController() };
    decodeRef.current = attempt;
    const { signal } = attempt.controller;
    void loadImageDecoder()
      .then(async ({ decodeImagePreview }) => {
        if (signal.aborted) return;
        const blob = await decodeImagePreview(
          src,
          /\.hei[cf]$/i.test(name) || /^image\/hei[cf]$/i.test(mimeType ?? ""),
          signal,
          allowLargeFile,
        );
        if (signal.aborted) return;
        attempt.objectUrl = URL.createObjectURL(blob);
        setPreviewUrl(attempt.objectUrl);
      })
      .catch((cause: unknown) => {
        if (signal.aborted) return;
        if (onDecodeError) onDecodeError(cause);
        else onError?.(event);
      });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the async decode and its blob URL live as long as this component
  useEffect(
    () => () => {
      const attempt = decodeRef.current;
      if (attempt === null) return;
      attempt.controller.abort();
      if (attempt.objectUrl) URL.revokeObjectURL(attempt.objectUrl);
    },
    [],
  );

  return <img {...props} src={previewUrl ?? src} onError={decode} />;
}
