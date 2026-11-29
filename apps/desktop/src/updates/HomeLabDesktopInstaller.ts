// @effect-diagnostics-next-line nodeBuiltinImport:off -- The installer outlives the desktop process and its Effect scopes.
import * as NodeChildProcess from "node:child_process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { ElectronUpdaterQuitAndInstallError } from "../electron/ElectronUpdater.ts";

const installScript = Buffer.from(
  `
$ErrorActionPreference = 'Stop'
$previous = Get-Process -Id $env:T3_HOMELAB_UPDATE_PID -ErrorAction SilentlyContinue
if ($previous -and -not $previous.WaitForExit(60000)) { exit 1 }
try {
  $installer = Start-Process -FilePath $env:T3_HOMELAB_INSTALLER -ArgumentList '/S','--force-run' -PassThru
  $installer.WaitForExit()
  if ($installer.ExitCode -eq 0) { exit 0 }
} catch {}
if (Test-Path -LiteralPath $env:T3_HOMELAB_DESKTOP_EXE) {
  Start-Process -FilePath $env:T3_HOMELAB_DESKTOP_EXE
}
exit 1
`,
  "utf16le",
).toString("base64");

export const startHomeLabDesktopInstaller = Effect.fn("startHomeLabDesktopInstaller")(function* (
  installerPath: string,
) {
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const executable = yield* HostProcess.ExecutablePath;
  const failure = (cause: unknown) =>
    new ElectronUpdaterQuitAndInstallError({
      cause,
      channel: null,
      isSilent: true,
      isForceRunAfter: true,
    });
  yield* Effect.callback<void, ElectronUpdaterQuitAndInstallError>((resume) => {
    try {
      // The installer must outlive both Electron and the backend serving the phone.
      const child = NodeChildProcess.spawn(
        path.join(
          env.SystemRoot ?? "C:\\Windows",
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe",
        ),
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", installScript],
        {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
          env: {
            ...env,
            T3_HOMELAB_UPDATE_PID: String(process.pid),
            T3_HOMELAB_INSTALLER: installerPath,
            T3_HOMELAB_DESKTOP_EXE: executable,
          },
        },
      );
      child.once("error", (cause) => resume(Effect.fail(failure(cause))));
      child.once("spawn", () => {
        child.unref();
        resume(Effect.void);
      });
    } catch (cause) {
      resume(Effect.fail(failure(cause)));
    }
  });
});
