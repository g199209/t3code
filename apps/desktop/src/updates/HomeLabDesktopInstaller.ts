import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { ElectronUpdaterQuitAndInstallError } from "../electron/ElectronUpdater.ts";

const updateRunner = `
$ErrorActionPreference = 'Stop'
$job = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'update.json') -Raw -Encoding UTF8 | ConvertFrom-Json
function Write-UpdateLog($message) {
  Add-Content -LiteralPath $job.logPath -Encoding UTF8 -Value ("{0:o} [{1}] {2}" -f [DateTime]::UtcNow, $job.taskName, $message) -ErrorAction SilentlyContinue
}

$canRestart = $false
try {
  if (-not (Test-Path -LiteralPath $job.installerPath -PathType Leaf)) {
    throw "Installer file is unavailable: $($job.installerPath)"
  }
  Write-UpdateLog 'Windows update runner is ready.'
  New-Item -Path (Join-Path $PSScriptRoot 'ready') -ItemType File | Out-Null

  $commit = Join-Path $PSScriptRoot 'commit'
  $cancel = Join-Path $PSScriptRoot 'cancel'
  $timeout = [DateTime]::UtcNow.AddMinutes(2)
  while (-not (Test-Path -LiteralPath $commit)) {
    if ((Test-Path -LiteralPath $cancel) -or [DateTime]::UtcNow -ge $timeout) {
      Write-UpdateLog 'Update handoff was cancelled or expired.'
      return
    }
    Start-Sleep -Milliseconds 200
  }

  $exitDeadline = [DateTime]::UtcNow.AddSeconds(60)
  while ((Get-Process -Id $job.previousPid -ErrorAction SilentlyContinue) -and ([DateTime]::UtcNow -lt $exitDeadline)) {
    Start-Sleep -Milliseconds 250
  }
  if (Get-Process -Id $job.previousPid -ErrorAction SilentlyContinue) {
    throw "Desktop process $($job.previousPid) did not exit within 60 seconds. Installation was skipped."
  }
  Start-Sleep -Milliseconds 500

  $canRestart = $true
  Write-UpdateLog "Starting installer: $($job.installerPath)"
  $installer = Start-Process -FilePath $job.installerPath -ArgumentList '/S' -PassThru
  $installer.WaitForExit()
  Write-UpdateLog "Installer exited with code $($installer.ExitCode)."
} catch {
  Write-UpdateLog "Update failed: $_"
} finally {
  if ($canRestart) {
    try {
      $desktop = Start-Process -FilePath $job.desktopExe -PassThru
      Write-UpdateLog "Desktop restarted with PID $($desktop.Id)."
    } catch {
      Write-UpdateLog "Desktop restart failed: $_"
    }
  }
  Unregister-ScheduledTask -TaskName $job.taskName -Confirm:$false -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $PSScriptRoot -Recurse -Force -ErrorAction SilentlyContinue
}
`;

const registerRunner = `
$ErrorActionPreference = 'Stop'
$job = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'update.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$registered = $false
try {
  $powershell = Join-Path $PSHOME 'powershell.exe'
  $runner = Join-Path $PSScriptRoot 'run-update.ps1'
  $arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $runner + '"'
  $action = New-ScheduledTaskAction -Execute $powershell -Argument $arguments
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 20)
  Register-ScheduledTask -TaskName $job.taskName -Action $action -Principal $principal -Settings $settings | Out-Null
  $registered = $true
  Start-ScheduledTask -TaskName $job.taskName

  $ready = Join-Path $PSScriptRoot 'ready'
  $timeout = [DateTime]::UtcNow.AddSeconds(15)
  while (-not (Test-Path -LiteralPath $ready)) {
    if ([DateTime]::UtcNow -ge $timeout) { throw 'The Windows update runner did not become ready.' }
    Start-Sleep -Milliseconds 200
  }
} catch {
  if ($registered) {
    Unregister-ScheduledTask -TaskName $job.taskName -Confirm:$false -ErrorAction SilentlyContinue
  }
  Add-Content -LiteralPath $job.logPath -Encoding UTF8 -Value ("{0:o} [{1}] Could not start the update runner: {2}" -f [DateTime]::UtcNow, $job.taskName, $_) -ErrorAction SilentlyContinue
  exit 1
}
`;

const installerFailure = (cause: unknown) =>
  new ElectronUpdaterQuitAndInstallError({
    cause,
    channel: null,
    isSilent: true,
    isForceRunAfter: true,
  });

const isInstallerFailure = Schema.is(ElectronUpdaterQuitAndInstallError);

const encodeUpdateJob = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      installerPath: Schema.String,
      desktopExe: Schema.String,
      previousPid: Schema.Number,
      logPath: Schema.String,
      taskName: Schema.String,
    }),
  ),
);

export interface HomeLabDesktopInstallerHandoff {
  readonly commit: Effect.Effect<void, ElectronUpdaterQuitAndInstallError>;
  readonly cancel: Effect.Effect<void>;
}

export const prepareHomeLabDesktopInstaller = Effect.fn("prepareHomeLabDesktopInstaller")(
  function* (installerPath: string, logPath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const env = yield* HostProcess.Environment;
    const desktopExe = yield* HostProcess.ExecutablePath;
    const powershell = path.join(
      env.SystemRoot ?? "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    const directory = yield* fs.makeTempDirectory({ prefix: "t3-homelab-update-" });
    const writeJobFile = (name: string, content: string) =>
      fs.writeFileString(path.join(directory, name), content);

    // The scheduler owns the worker process, independently of Electron. The worker waits for
    // the commit marker before touching the install, so preparation failures leave the Hub up.
    yield* Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(logPath), { recursive: true });
      const updateJob = yield* encodeUpdateJob({
        installerPath,
        desktopExe,
        previousPid: process.pid,
        logPath,
        taskName: `T3Code-${path.basename(directory)}`,
      });
      yield* writeJobFile("update.json", updateJob);
      yield* writeJobFile("run-update.ps1", updateRunner);
      const registrarPath = path.join(directory, "register-update.ps1");
      yield* writeJobFile("register-update.ps1", registerRunner);
      const exitCode = yield* Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawner.spawn(
            ChildProcess.make(
              powershell,
              [
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                registrarPath,
              ],
              { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true },
            ),
          );
          return yield* child.exitCode;
        }),
      ).pipe(Effect.timeout("25 seconds"));
      if (exitCode !== 0) {
        return yield* installerFailure(
          new Error(`Windows update runner preparation failed. See ${logPath}.`),
        );
      }
    }).pipe(
      Effect.onError(() =>
        fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore),
      ),
    );

    return {
      commit: writeJobFile("commit", "").pipe(Effect.mapError(installerFailure)),
      cancel: writeJobFile("cancel", "").pipe(Effect.ignore),
    } satisfies HomeLabDesktopInstallerHandoff;
  },
  Effect.mapError((cause) => (isInstallerFailure(cause) ? cause : installerFailure(cause))),
);
