import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render, stubGlobal } from "../../../test/render";
import { useDesktopLanForward } from "../../state/desktopLanForwards";
import { CopyLanConnectionAddress } from "./LanConnectionAddress";

const environmentId = EnvironmentId.make("lan-forwarded-wsl");

function AddressFixture() {
  const url = useDesktopLanForward(environmentId);
  return url === null ? null : (
    <div>
      <span>{url}</span>
      <CopyLanConnectionAddress url={url} />
    </div>
  );
}

it("shows and copies the Desktop address for the selected environment", async () => {
  const url = "http://192.168.10.20:3774";
  using _bridge = stubGlobal("desktopBridge", {
    getLanForwards: async () => [
      { environmentId: EnvironmentId.make("another-host"), url: "http://192.168.10.20:3775" },
      { environmentId, url },
    ],
  });
  using clipboard = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await using screen = await render(<AddressFixture />);
  await expect.element(screen.getByText(url)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Copy address" }));
  await expect.poll(() => clipboard.mock.lastCall?.[0]).toBe(url);
});
