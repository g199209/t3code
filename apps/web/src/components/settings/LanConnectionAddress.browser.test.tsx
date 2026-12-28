import { MobileHubSettings } from "./MobileHubSettings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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

it("shows a cancellable Hub QR and confirms device revocation", async () => {
  let revoked = false,
    cancelled = false;
  await using screen = await render(
    <MobileHubSettings
      manage={async (command) => {
        if (command.type === "cancel") cancelled = true;
        if (command.type === "revoke") revoked = command.id === "phone";
        return {
          available: true,
          devices: revoked
            ? []
            : [{ id: "phone", name: "Android test", revoking: false, count: 2 }],
          ...(command.type === "invite"
            ? { invite: { id: "new", url: "http://127.0.0.1:38658/#token=test", expires: 1000 } }
            : {}),
        };
      }}
    />,
  );
  const pair = screen.getByRole("button", { name: "Pair new device" });
  await expect.element(pair).toBeEnabled();
  await userEvent.click(pair);
  await expect.element(screen.getByText("Scan in Add Environment on your phone")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await expect.poll(() => cancelled).toBe(true);
  await userEvent.click(screen.getByRole("button", { name: "Revoke" }));
  expect(revoked).toBe(false);
  await userEvent.click(screen.getByRole("button", { name: "Confirm revocation" }));
  await expect.element(screen.getByText("Android test")).not.toBeInTheDocument();
  expect(revoked).toBe(true);
});
