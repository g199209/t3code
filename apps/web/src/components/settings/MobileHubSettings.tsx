import type {
  DesktopBridge,
  DesktopMobileHubCommand,
  DesktopMobileHubStatus,
} from "@t3tools/contracts/ipc";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { Button } from "../ui/button";
import { QRCodeSvg } from "../ui/qr-code";
import { SettingsRow, SettingsSection } from "./settingsLayout";

type Manage = NonNullable<DesktopBridge["mobileHub"]>;

export function MobileHubSettings({ manage }: { readonly manage: Manage }) {
  const gt = useGT();
  const [status, setStatus] = useState<DesktopMobileHubStatus>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<string>();
  const inviteId = useRef<string | undefined>(undefined);
  const generation = useRef(0);
  const pending = useRef(false);
  async function send(command: DesktopMobileHubCommand) {
    if (pending.current) return;
    pending.current = true;
    const current = generation.current;
    if (command.type !== "status") setBusy(true);
    try {
      const state = await manage(command);
      if (current !== generation.current) {
        if (command.type === "invite" && state.invite)
          void manage({ type: "cancel", id: state.invite.id }).catch(() => undefined);
        return;
      }
      inviteId.current = state.invite?.id;
      setStatus(state);
      setError(false);
      if (command.type !== "status") setConfirm(undefined);
    } catch {
      setError(true);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const refresh = useEffectEvent(() => {
    void send({ type: "status" });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep an outstanding QR in sync and cancel it when leaving the page.
  useEffect(() => {
    const initial = window.setTimeout(refresh, 0);
    const interval = window.setInterval(refresh, 2500);
    return () => {
      generation.current++;
      pending.current = false;
      window.clearTimeout(initial);
      window.clearInterval(interval);
      if (inviteId.current)
        void manage({ type: "cancel", id: inviteId.current }).catch(() => undefined);
    };
  }, [manage]);

  return (
    <SettingsSection title={gt`Mobile devices`}>
      <SettingsRow
        title={gt`Desktop Hub`}
        description={
          error
            ? gt`Could not reach Desktop Hub. Check the network and secure storage.`
            : status && !status.available
              ? gt`Connect to a private network and allow remote clients to pair.`
              : gt`One scan grants access to current and future shared environments, including SSH and WSL. Enable Network access to include the local server.`
        }
        control={
          status?.invite ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void send({ type: "cancel", id: status.invite!.id })}
            >{gt`Cancel`}</Button>
          ) : (
            <Button
              size="sm"
              disabled={busy || !status?.available}
              onClick={() => void send({ type: "invite" })}
            >{gt`Pair new device`}</Button>
          )
        }
      />
      {status?.invite ? (
        <SettingsRow
          title={gt`Scan in Add Environment on your phone`}
          description={gt`This code works once and expires in five minutes. Only scan it on a device you trust.`}
          control={
            <div className="rounded-lg bg-white p-2">
              <QRCodeSvg
                value={status.invite.url}
                title={gt`Pair new device`}
                level="M"
                size={184}
                marginSize={4}
                foregroundColor="#000"
                backgroundColor="#fff"
              />
            </div>
          }
        />
      ) : null}
      {status?.devices.map((device) => (
        <SettingsRow
          key={device.id}
          title={device.name}
          description={
            device.revoking
              ? gt`Access revoked on this Hub. Waiting for offline environments to reconnect.`
              : gt`Authorized environments · ${{ count: device.count }}`
          }
          control={
            device.revoking ? null : confirm === device.id ? (
              <div className="flex gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setConfirm(undefined)}
                >{gt`Cancel`}</Button>
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => void send({ type: "revoke", id: device.id })}
                >{gt`Confirm revocation`}</Button>
              </div>
            ) : (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => setConfirm(device.id)}
              >{gt`Revoke`}</Button>
            )
          }
        />
      ))}
    </SettingsSection>
  );
}
