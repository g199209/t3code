import { T, useGT } from "gt-react-native";

import { Button } from "./Button";
import { ControlPill } from "./ControlPill";
import * as Dialog from "./Dialog";
import { createContext, useContext, useEffect, useEffectEvent, useState } from "react";
import { Modal, View } from "react-native";
import ImageViewing from "react-native-image-viewing";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { openAttachmentInViewer } from "../../lib/attachmentDownload";
import { nativeSvgPreviewUri } from "../../lib/svgDataUrl";
import { useRefreshAssetUrl } from "../../state/assets";
import { useMediaActions } from "../../state/mediaActions";
import type {
  FilePreviewImages,
  FilePreviewModalProps,
  FilePreviewViewerProps,
  ResolvedFilePreviewDocument,
} from "./FilePreviewModal.types";
import { FilePreviewSession } from "./FilePreviewSession";
import { MediaPreviewHeader } from "../MediaPreviewHeader";

export type {
  FilePreviewItem,
  FilePreviewSource,
  ResolvedFilePreviewSource,
} from "./FilePreviewModal.types";
import { PdfPreview } from "../PdfPreview";
import { SheetHeader } from "./SheetHeader";
import { AppText as Text } from "./AppText";

function PdfDocumentPreview(props: {
  readonly source: ResolvedFilePreviewDocument;
  readonly onRequestClose: () => void;
  readonly onOpenError?: (error: unknown) => void;
  readonly onAttachFile?: FilePreviewViewerProps["onAttachFile"];
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const media = useMediaActions(props.source.actionsSource, props.onRequestClose, {
    onAttachFile: props.onAttachFile,
  });
  const remote =
    props.source.actionsSource && "resource" in props.source.actionsSource
      ? props.source.actionsSource
      : null;
  const refreshAssetUrl = useRefreshAssetUrl(
    remote?.environmentId ?? null,
    remote?.resource ?? null,
  );
  const save = media.actions.find((action) => action.id === "save");
  const addToChat = media.actions.find((action) => action.id === "add-to-chat");
  return (
    <Modal
      animationType="slide"
      onRequestClose={props.onRequestClose}
      statusBarTranslucent
      navigationBarTranslucent
    >
      <View
        className="flex-1 bg-card"
        style={{ paddingTop: insets.top, paddingBottom: insets.bottom }}
      >
        <SheetHeader
          presentation="inline"
          title={props.source.name ?? gt`PDF`}
          onClose={props.onRequestClose}
          actions={[
            ...(addToChat
              ? [
                  {
                    accessibilityLabel: addToChat.title,
                    icon: "plus.bubble" as const,
                    disabled: addToChat.disabled,
                    onPress: addToChat.run,
                  },
                ]
              : []),
            ...(save
              ? [
                  {
                    accessibilityLabel: gt`Save or share`,
                    icon: "square.and.arrow.up" as const,
                    disabled: save.disabled,
                    loading: media.sharing,
                    onPress: () => void save.run(),
                  },
                ]
              : []),
          ]}
        />
        <PdfPreview
          uri={props.source.uri}
          {...(remote
            ? {
                refreshUri: async () => {
                  const url = await refreshAssetUrl();
                  return url ? url + (props.source.srcFragment ?? "") : null;
                },
              }
            : {})}
          onNotPdf={
            props.source.webLink
              ? (error) => {
                  props.onOpenError?.(error);
                  props.onRequestClose();
                }
              : undefined
          }
        />
      </View>
    </Modal>
  );
}

function DocumentPreview(props: {
  readonly source: ResolvedFilePreviewDocument;
  readonly onRequestClose: () => void;
  readonly onOpenError?: (error: unknown) => void;
}) {
  const gt = useGT();
  const { uri, name } = props.source;
  const onRequestClose = useEffectEvent(props.onRequestClose);
  const onOpenError = useEffectEvent((error: unknown) => {
    if (props.onOpenError) props.onOpenError(error);
    else
      Dialog.alert(
        gt`Could not open document`,
        gt`A compatible viewer must be installed. Check your connection and try again.`,
      );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the attachment in an external viewer and aborts the open on cleanup
  useEffect(() => {
    const controller = new AbortController();
    const input = {
      uri,
      attachment: {
        name: name ?? "Document",
        mimeType:
          props.source.mimeType ??
          (props.source.kind === "pdf" ? "application/pdf" : "application/octet-stream"),
      },
      signal: controller.signal,
      webLink: props.source.webLink,
    };
    const opened = openAttachmentInViewer(input);
    void opened
      .catch((error: unknown) => {
        if (!controller.signal.aborted) onOpenError(error);
      })
      .finally(() => {
        if (!controller.signal.aborted) onRequestClose();
      });
    return () => controller.abort();
  }, [uri, name, props.source.mimeType, props.source.kind, props.source.webLink]);
  return (
    <Modal transparent animationType="fade" onRequestClose={props.onRequestClose}>
      <View className="flex-1 items-center justify-center bg-backdrop p-6">
        <View className="w-full max-w-sm gap-4 rounded-2xl bg-sheet-solid p-6">
          <Text className="font-t3-semibold text-foreground">
            <T>Opening document…</T>
          </Text>
          <Text className="text-foreground-muted" numberOfLines={2}>
            {name ?? gt`Document`}
          </Text>
          <View className="items-end">
            <Button label={gt`Cancel`} tone="text" onPress={props.onRequestClose} />
          </View>
        </View>
      </View>
    </Modal>
  );
}

type ImagePreviewProps = Pick<FilePreviewViewerProps, "onAttachFile"> & {
  readonly source: FilePreviewImages;
  readonly showHeader: boolean;
  readonly onRequestClose: () => void;
};

interface ImagePreviewContextValue extends ImagePreviewProps {
  readonly originalIndices: ReadonlySet<number>;
  readonly onShowOriginal: (imageIndex: number) => void;
}

const ImagePreviewContext = createContext<ImagePreviewContextValue | null>(null);

// Keyed by page so swiping away clears the busy state and aborts pending share preparation.
function ImagePreviewHeader(header: { readonly imageIndex: number }) {
  return <ImagePreviewPageHeader key={header.imageIndex} imageIndex={header.imageIndex} />;
}

function ImagePreviewPageHeader(header: { readonly imageIndex: number }) {
  const props = useContext(ImagePreviewContext)!;
  const source = props.source.images[header.imageIndex];
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const mediaActions = useMediaActions(source?.actionsSource, props.onRequestClose, {
    keepSavingAfterClose: true,
    onAttachFile: props.onAttachFile,
  });
  return (
    <View className="bg-black/70" style={{ paddingTop: insets.top }}>
      <MediaPreviewHeader
        title={source?.name ?? gt`Image`}
        media={mediaActions}
        closeAccessibilityLabel={gt`Close image`}
        onClose={props.onRequestClose}
      />
    </View>
  );
}

function ImagePreviewFooter(footer: { readonly imageIndex: number }) {
  const props = useContext(ImagePreviewContext)!;
  const source = props.source.images[footer.imageIndex];
  const gt = useGT();
  const insets = useSafeAreaInsets();
  if (!source?.originalUri || source.originalUri === source.uri) {
    return null;
  }
  const showingOriginal = props.originalIndices.has(footer.imageIndex);
  return (
    <View
      className="items-center px-4 pt-2"
      style={{ paddingBottom: Math.max(insets.bottom ?? 0, 16) }}
    >
      <ControlPill
        variant="pill"
        label={showingOriginal ? gt`Original` : gt`View original`}
        disabled={showingOriginal}
        onPress={() => props.onShowOriginal(footer.imageIndex)}
      />
    </View>
  );
}

// Images still resolving show the viewer's loading page, and remount by key once their URL arrives.
function imageViewingProps(source: FilePreviewImages, originalIndices: ReadonlySet<number>) {
  const resolvedUris = source.images.map((image, index) =>
    originalIndices.has(index) && image.originalUri ? image.originalUri : image.uri,
  );
  return {
    images: resolvedUris.map((uri) => (uri ? { uri: nativeSvgPreviewUri(uri) } : {})),
    keyExtractor: (_: unknown, index: number) => resolvedUris[index] ?? `pending:${index}`,
    // Stays fixed: react-native-image-viewing remounts the Modal and replays its fade when it changes.
    imageIndex: source.selectedIndex,
  };
}

function ImagePreview(props: ImagePreviewProps) {
  const [originalIndices, setOriginalIndices] = useState<ReadonlySet<number>>(() => new Set());
  const hasOriginalOption = props.source.images.some(
    (image) => image.originalUri !== undefined && image.originalUri !== image.uri,
  );
  const onShowOriginal = (imageIndex: number) => {
    setOriginalIndices((current) => {
      if (current.has(imageIndex)) return current;
      const next = new Set(current);
      next.add(imageIndex);
      return next;
    });
  };
  return (
    <ImagePreviewContext value={{ ...props, originalIndices, onShowOriginal }}>
      <ImageViewing
        {...imageViewingProps(props.source, originalIndices)}
        visible
        presentationStyle="fullScreen"
        onRequestClose={props.onRequestClose}
        swipeToCloseEnabled={false}
        doubleTapToZoomEnabled
        {...(props.showHeader ? { HeaderComponent: ImagePreviewHeader } : {})}
        {...(hasOriginalOption ? { FooterComponent: ImagePreviewFooter } : {})}
      />
    </ImagePreviewContext>
  );
}

function AndroidFilePreview(props: FilePreviewViewerProps) {
  const { source } = props;
  if (source.kind === "pdf") return <PdfDocumentPreview {...props} source={source} />;
  if (source.kind !== "image") return <DocumentPreview {...props} source={source} />;
  const selected = source.images[source.selectedIndex]!;
  const images = source.images.filter((image) => !image.failed);
  const gallery = { ...source, images, selectedIndex: images.indexOf(selected) };
  return (
    <ImagePreview
      source={gallery}
      showHeader={Boolean(selected.actionsSource)}
      onRequestClose={props.onRequestClose}
      onAttachFile={props.onAttachFile}
    />
  );
}

/** Shows images, PDFs and documents full screen. */
export function FilePreviewModal(props: FilePreviewModalProps) {
  return <FilePreviewSession {...props} progressiveGallery={false} Viewer={AndroidFilePreview} />;
}
