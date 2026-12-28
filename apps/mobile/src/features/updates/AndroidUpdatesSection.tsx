import { useAtomValue } from "@effect/atom-react";
import {
  type AndroidUpdateRelease,
  normalizeAndroidUpdateOrigin,
} from "@t3tools/shared/androidUpdate";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Application from "expo-application";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsRow } from "../settings/components/SettingsRow";
import { SettingsSection } from "../settings/components/SettingsSection";
import {
  type AndroidUpdateDownloadStatus,
  canInstallAndroidUpdates,
  cancelAndroidUpdate,
  checkAndroidUpdate,
  formatAndroidUpdateProgress,
  getAndroidUpdateStatus,
  installAndroidUpdate,
  installReadyAndroidUpdate,
  subscribeAndroidUpdateStatus,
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
  const [checkStatus, setCheckStatus] = useState<"idle" | "checking" | "current">("idle");
  const [downloadStatus, setDownloadStatus] = useState<AndroidUpdateDownloadStatus>(() =>
    getAndroidUpdateStatus(),
  );
  const inFlight = useRef(false);
  const previousPhaseRef = useRef(downloadStatus.phase);

  const showError = useEffectEvent((error: unknown) => {
    Dialog.alert(
      gt`Android update failed`,
      error instanceof Error ? error.message : gt`Try again.`,
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to native Android foreground download status events
  useEffect(() => {
    if (!canInstallAndroidUpdates) return;
    const syncStatus = (next: AndroidUpdateDownloadStatus) => {
      const previousPhase = previousPhaseRef.current;
      previousPhaseRef.current = next.phase;
      setDownloadStatus(next);
      if (
        next.phase === "error" &&
        (previousPhase === "downloading" || previousPhase === "verifying") &&
        next.errorMessage
      ) {
        showError(new Error(next.errorMessage));
      }
    };
    syncStatus(getAndroidUpdateStatus());
    return subscribeAndroidUpdateStatus(syncStatus);
  }, []);

  if (!canInstallAndroidUpdates) return null;

  function changeSource() {
    Dialog.prompt({
      title: gt`Android update source`,
      message: gt`Enter the update source address from Sharing & access on Desktop.`,
      initialValue: origin ?? "",
      confirmText: gt`Save`,
      onConfirm: (input) => {
        try {
          const next = input.trim() ? normalizeAndroidUpdateOrigin(input) : "";
          setAvailable([null, null]);
          setCheckStatus("idle");
          void save({ androidUpdateOrigin: next }).then((result) => {
            if (result._tag === "Failure")
              showError(new Error(gt`Could not save the update source.`));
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
    setCheckStatus("checking");
    try {
      const applicationId = Application.applicationId;
      const versionCode = Number(Application.nativeBuildVersion);
      if (!applicationId || !Number.isSafeInteger(versionCode) || versionCode < 1) {
        throw new Error(gt`Could not read the installed Android version.`);
      }
      const release = await checkAndroidUpdate(origin, { applicationId, versionCode });
      setAvailable(release === null ? [null, null] : [origin, release]);
      setCheckStatus(release === null ? "current" : "idle");
    } catch (error) {
      setCheckStatus("idle");
      showError(error);
    } finally {
      inFlight.current = false;
    }
  }

  async function install() {
    if (!origin || releaseOrigin !== origin || !available || inFlight.current) return;
    inFlight.current = true;
    try {
      const outcome = await installAndroidUpdate(origin, available);
      if (outcome === "permission-required") {
        Dialog.alert(
          gt`Allow app installation`,
          gt`Allow T3 Code to install apps in Android settings, then tap the update again.`,
        );
      }
    } catch (error) {
      showError(error);
    } finally {
      inFlight.current = false;
    }
  }

  async function installReady() {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const outcome = await installReadyAndroidUpdate();
      if (outcome === "permission-required") {
        Dialog.alert(
          gt`Allow app installation`,
          gt`Allow T3 Code to install apps in Android settings, then tap the update again.`,
        );
      }
    } catch (error) {
      showError(error);
    } finally {
      inFlight.current = false;
    }
  }

  const isBackgroundBusy =
    downloadStatus.phase === "downloading" || downloadStatus.phase === "verifying";
  const busy = checkStatus === "checking" || isBackgroundBusy;
  const availableMatchesNative =
    available !== null &&
    releaseOrigin === origin &&
    downloadStatus.sha256 === available.sha256 &&
    downloadStatus.versionCode === available.versionCode;

  const progressText = formatAndroidUpdateProgress(
    downloadStatus.downloadedBytes,
    downloadStatus.totalBytes,
  );
  const installRowValue = (() => {
    if (!availableMatchesNative) return gt`Download and install`;
    if (downloadStatus.phase === "downloading") {
      return progressText ? gt`Downloading ${{ progress: progressText }}` : gt`Downloading…`;
    }
    if (downloadStatus.phase === "verifying") return gt`Verifying…`;
    if (downloadStatus.phase === "ready") return gt`Tap to install`;
    if (downloadStatus.phase === "error" && downloadStatus.downloadedBytes > 0) {
      return gt`Tap to resume`;
    }
    return gt`Download and install`;
  })();

  return (
    <SettingsSection title={gt`Android updates`}>
      <SettingsRow
        icon="desktopcomputer"
        label={gt`Update source`}
        value={origin || gt`Set Desktop address`}
        disabled={busy || !AsyncResult.isSuccess(preferences)}
        onPress={changeSource}
      />
      <SettingsRow
        icon="arrow.clockwise"
        label={gt`Check for updates`}
        value={
          checkStatus === "checking"
            ? gt`Checking…`
            : checkStatus === "current"
              ? gt`Up to date`
              : ""
        }
        disabled={!origin || busy}
        onPress={() => void check()}
      />
      {available && releaseOrigin === origin ? (
        <SettingsRow
          icon="arrow.down.circle"
          label={gt`Install ${{ version: available.versionName }}`}
          value={installRowValue}
          disabled={busy}
          onPress={() => void install()}
        />
      ) : isBackgroundBusy ? (
        <SettingsRow
          icon="arrow.down.circle"
          label={gt`Updating ${{ version: downloadStatus.versionName ?? "" }}`}
          value={
            downloadStatus.phase === "verifying" ? gt`Verifying…` : progressText || gt`Downloading…`
          }
          disabled
        />
      ) : downloadStatus.phase === "ready" && downloadStatus.versionName ? (
        <SettingsRow
          icon="arrow.down.circle"
          label={gt`Install ${{ version: downloadStatus.versionName }}`}
          value={gt`Tap to install`}
          disabled={busy}
          onPress={() => void installReady()}
        />
      ) : null}
      {isBackgroundBusy ? (
        <SettingsRow
          icon="xmark.circle"
          label={gt`Cancel download`}
          onPress={() => cancelAndroidUpdate()}
        />
      ) : null}
    </SettingsSection>
  );
}
