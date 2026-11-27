import { useAtomValue } from "@effect/atom-react";
import {
  type AndroidUpdateRelease,
  normalizeAndroidUpdateOrigin,
} from "@t3tools/shared/androidUpdate";
import { AsyncResult } from "effect/reactivity";
import * as Application from "expo-application";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsRow } from "../settings/components/SettingsRow";
import { SettingsSection } from "../settings/components/SettingsSection";
import {
  canInstallAndroidUpdates,
  checkAndroidUpdate,
  installAndroidUpdate,
} from "./android-desktop-update";

export function AndroidUpdatesSection() {
  const gt = useGT();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  const origin = AsyncResult.isSuccess(preferences)
    ? preferences.value.androidUpdateOrigin
    : undefined;
  const [[releaseOrigin, available], setAvailable] = useState<
    readonly [string, AndroidUpdateRelease] | readonly [null, null]
  >([null, null]);
  const [status, setStatus] = useState<"idle" | "checking" | "current" | "downloading">("idle");
  const inFlight = useRef(false);
  if (!canInstallAndroidUpdates) return null;

  function showError(error: unknown) {
    Dialog.alert(
      gt("Android update failed"),
      error instanceof Error ? error.message : gt("Try again."),
    );
  }

  function changeSource() {
    Dialog.prompt({
      title: gt("Android update source"),
      message: gt("Enter the update source address from Sharing & access on Desktop."),
      initialValue: origin ?? "",
      confirmText: gt("Save"),
      onConfirm: (input) => {
        try {
          const next = input.trim() ? normalizeAndroidUpdateOrigin(input) : "";
          setAvailable([null, null]);
          setStatus("idle");
          void save({ androidUpdateOrigin: next }).then((result) => {
            if (result._tag === "Failure")
              showError(new Error(gt("Could not save the update source.")));
          });
        } catch (error) {
          showError(error);
        }
      },
    });
  }

  async function check() {
    if (!origin || inFlight.current) return;
    inFlight.current = true;
    setAvailable([null, null]);
    setStatus("checking");
    try {
      const applicationId = Application.applicationId;
      const versionCode = Number(Application.nativeBuildVersion);
      if (!applicationId || !Number.isSafeInteger(versionCode) || versionCode < 1) {
        throw new Error(gt("Could not read the installed Android version."));
      }
      const release = await checkAndroidUpdate(origin, { applicationId, versionCode });
      setAvailable(release === null ? [null, null] : [origin, release]);
      setStatus(release === null ? "current" : "idle");
    } catch (error) {
      setStatus("idle");
      showError(error);
    } finally {
      inFlight.current = false;
    }
  }

  async function install() {
    if (!origin || releaseOrigin !== origin || !available || inFlight.current) return;
    inFlight.current = true;
    setStatus("downloading");
    try {
      if ((await installAndroidUpdate(origin, available)) === "permission-required") {
        Dialog.alert(
          gt("Allow app installation"),
          gt("Allow T3 Code to install apps in Android settings, then tap the update again."),
        );
      }
    } catch (error) {
      showError(error);
    } finally {
      setStatus("idle");
      inFlight.current = false;
    }
  }

  const busy = status === "checking" || status === "downloading";
  return (
    <SettingsSection title={gt("Android updates")}>
      <SettingsRow
        icon="desktopcomputer"
        label={gt("Update source")}
        value={origin || gt("Set Desktop address")}
        disabled={busy || !AsyncResult.isSuccess(preferences)}
        onPress={changeSource}
      />
      <SettingsRow
        icon="arrow.clockwise"
        label={gt("Check for updates")}
        value={
          status === "checking" ? gt("Checking…") : status === "current" ? gt("Up to date") : ""
        }
        disabled={!origin || busy}
        onPress={() => void check()}
      />
      {available && releaseOrigin === origin ? (
        <SettingsRow
          icon="arrow.down.circle"
          label={gt("Install {version}", { version: available.versionName })}
          value={status === "downloading" ? gt("Downloading…") : gt("Download and install")}
          disabled={busy}
          onPress={() => void install()}
        />
      ) : null}
    </SettingsSection>
  );
}
