import { act, render, type Screen } from "../../../test/render";
import { expect, it, vi } from "vite-plus/test";
import { AttachmentImage } from "./AttachmentImage";
import { decodeImagePreview } from "../files/decodeImagePreview";

vi.mock("../files/decodeImagePreview", () => ({
  decodeImagePreview: vi.fn(),
}));

const revokeUrl = vi.fn();
const bitmap = new Blob(["png"], { type: "image/png" });

function setup() {
  revokeUrl.mockReset();
  vi.mocked(decodeImagePreview).mockReset().mockResolvedValue(bitmap);
}

function image(screen: Screen) {
  const img = screen.container.querySelector("img");
  expect(img).not.toBeNull();
  return img!;
}

// Stands in for the browser failing to decode the current source.
async function failDecode(screen: Screen) {
  const img = image(screen);
  await act(() => {
    img.dispatchEvent(new Event("error"));
  });
  await act(() => vi.dynamicImportSettled());
  return img;
}

it.each([
  { name: "photo.HEIC", mimeType: undefined, heif: true },
  { name: "scan.TIFF", mimeType: undefined, heif: false },
])(
  "converts $name after native decoding fails and releases its preview",
  async ({ name, mimeType, heif }) => {
    setup();
    using _createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:jpeg");
    using _revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(revokeUrl);
    await using screen = await render(
      <AttachmentImage src="https://environment.test/photo" name={name} mimeType={mimeType} />,
    );
    expect(decodeImagePreview).not.toHaveBeenCalled();
    await failDecode(screen);
    expect(image(screen).getAttribute("src")).toBe("blob:jpeg");
    expect(decodeImagePreview).toHaveBeenCalledWith(
      "https://environment.test/photo",
      heif,
      expect.any(AbortSignal),
      false,
    );
    await screen.unmount();
    expect(revokeUrl).toHaveBeenCalledWith("blob:jpeg");
  },
);

it("downscales large thumbnails to thumbnailMaxEdge while keeping GIFs untouched", async () => {
  const sourceCanvas = new OffscreenCanvas(1600, 1200);
  const context = sourceCanvas.getContext("2d")!;
  context.fillStyle = "#336699";
  context.fillRect(0, 0, 1600, 1200);
  const largeBlob = await sourceCanvas.convertToBlob({ type: "image/png" });
  const largeUrl = URL.createObjectURL(largeBlob);
  try {
    await using screen = await render(
      <AttachmentImage
        src={largeUrl}
        name="screenshot-4k.png"
        mimeType="image/png"
        thumbnailMaxEdge={256}
      />,
    );
    await vi.waitFor(() => {
      const img = screen.container.querySelector("img");
      expect(img).not.toBeNull();
      expect(img!.complete).toBe(true);
      expect(img!.naturalWidth).toBe(256);
      expect(img!.naturalHeight).toBe(192);
      expect(img!.getAttribute("src")).not.toBe(largeUrl);
    });
  } finally {
    URL.revokeObjectURL(largeUrl);
  }

  await using gifScreen = await render(
    <AttachmentImage
      src="https://environment.test/anim.gif"
      name="anim.gif"
      mimeType="image/gif"
      thumbnailMaxEdge={256}
    />,
  );
  expect(image(gifScreen).getAttribute("src")).toBe("https://environment.test/anim.gif");
});
