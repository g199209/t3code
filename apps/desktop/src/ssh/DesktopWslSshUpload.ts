import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import { parseSshResolveOutput, runSshCommand } from "@t3tools/ssh/command";
import { SshCommandError } from "@t3tools/ssh/errors";
import type { BundledRuntimeUpload } from "@t3tools/ssh/tunnel";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import {
  runWslProcess,
  runWslShell,
  type DesktopWslEnvironment,
} from "../wsl/DesktopWslEnvironment.ts";

const LOCAL_PROBE_TIMEOUT = Duration.seconds(15);
const shellOptions = { resolveNode: false } as const;
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** Send only the script over wsl.exe's stdin. Native WSL ssh reads the archive from disk. */
export function buildWslSshUploadScript(input: {
  readonly target: DesktopSshEnvironmentTarget;
  readonly archivePath: string;
  readonly remoteCommandArgs: ReadonlyArray<string>;
}): string {
  const { target } = input;
  const remote = input.remoteCommandArgs.join(" ");
  return `set -eu
export LC_ALL=C
host=${quote(target.hostname)}
user=${quote(target.username ?? "")}
port=${quote(String(target.port ?? 22))}
alias=${quote(target.alias)}
archive=${quote(input.archivePath)}
remote=${quote(remote)}

# Ask OpenSSH which config files it reads, including its resolved Include files.
# Windows and WSL may name the very same endpoint differently.
config_files=$(ssh -vG -- "$host" 2>&1 | tr -d '\\r' | sed -n 's/^debug1: Reading configuration data //p')
list_aliases() {
  printf '%s\\n' "$alias"
  printf '%s\\n' "$config_files" | while IFS= read -r path; do
    [ -r "$path" ] || continue
    awk '
      { sub(/^[[:space:]]*/, ""); sub(/[[:space:]]*=[[:space:]]*/, " ") }
      tolower($1) == "host" {
        for (i=2; i<=NF && $i !~ /^#/; i++) {
          gsub(/^"|"$/, "", $i)
          if ($i !~ /^[-!]/ && $i !~ /[*?]/) print $i
        }
      }
    ' "$path"
  done
}

matching_destination() {
  ssh -G "$@" 2>/dev/null | awk -v host="$host" -v user="$user" -v port="$port" '
    function normalized(name) { sub(/\\.$/, "", name); return tolower(name) }
    $1 == "hostname" { h=$2 }
    $1 == "user" { u=$2 }
    $1 == "port" { p=$2 }
    END { exit !(normalized(h) == normalized(host) && u == user && p == port) }
  '
}

run_ssh() {
  ssh -T -o BatchMode=yes -o ConnectTimeout=6 -o ClearAllForwardings=yes \\
    -o RemoteCommand=none -o ServerAliveInterval=15 -o ServerAliveCountMax=3 "$@"
}

dest=$(list_aliases | awk 'NF == 1 && !seen[$0]++' | while IFS= read -r candidate; do
  if matching_destination -- "$candidate" && run_ssh -- "$candidate" true </dev/null >/dev/null 2>&1; then
    printf '%s\\n' "$candidate"
    break
  fi
done)
if [ -z "$dest" ]; then
  dest="$user@$host"
  if ! matching_destination -p "$port" -- "$dest" || ! run_ssh -p "$port" -- "$dest" true </dev/null >/dev/null 2>&1; then
    printf 'No WSL SSH destination could authenticate to %s@%s:%s. Check the distro SSH config and key.\\n' "$user" "$host" "$port" >&2
    exit 1
  fi
fi
printf 'Uploading runtime with WSL SSH alias %s.\\n' "$dest" >&2
run_ssh -p "$port" -- "$dest" "$remote" < "$archive"
`;
}

function wslUploadError(
  distro: string,
  reason: string,
  exitCode: number | null = null,
  stderr = "",
) {
  return new SshCommandError({
    command: ["wsl.exe", "--distribution", distro, "--exec", "ssh"],
    exitCode,
    stderr,
    message: `WSL SSH runtime upload (${distro}): ${reason}`,
  });
}

export const makeWslBundledRuntimeUpload = (
  wsl: Pick<DesktopWslEnvironment["Service"], "isAvailable" | "listDistros" | "windowsToWslPath">,
): BundledRuntimeUpload =>
  Effect.fn("desktop.ssh.uploadBundledRuntimeThroughWsl")(function* (input) {
    if (!(yield* wsl.isAvailable)) return false;
    const distros = yield* wsl.listDistros;
    const distro = (distros.find((candidate) => candidate.isDefault) ?? distros[0])?.name;
    if (distro === undefined) return false;

    // Resolve with the exact Windows options used for launch, including its user and port overrides.
    const output = yield* runSshCommand(input.target, {
      preHostArgs: ["-G"],
      timeoutMs: 10_000,
    }).pipe(
      Effect.mapError((cause) =>
        cause._tag === "SshCommandError"
          ? wslUploadError(distro, cause.message, cause.exitCode, cause.stderr)
          : wslUploadError(distro, cause.message),
      ),
    );
    const target = parseSshResolveOutput(input.target.alias, output.stdout);
    if (target.username === null || target.port === null) {
      return yield* wslUploadError(distro, "could not determine the Windows SSH endpoint.");
    }
    const timeout = Duration.millis(input.timeoutMs);
    const upload = Effect.fn("desktop.ssh.runWslRuntimeUpload")(function* (archivePath: string) {
      const result = yield* runWslShell(
        distro,
        buildWslSshUploadScript({
          target,
          archivePath,
          remoteCommandArgs: input.remoteCommandArgs,
        }),
        timeout,
        shellOptions,
      );
      if (result.transportFailure === null && result.exitCode === 0) return true;
      const detail = result.stderr.trim().slice(-1_200);
      const reason =
        result.transportFailure === "timeout"
          ? "the upload timed out."
          : detail || `SSH exited with code ${result.exitCode}.`;
      return yield* wslUploadError(distro, reason, result.exitCode, detail);
    });

    const mounted = yield* wsl
      .windowsToWslPath(distro, input.archivePath)
      .pipe(Effect.catchTags({ TimeoutError: () => Effect.succeed(Option.none<string>()) }));
    if (Option.isSome(mounted)) {
      const accessible = yield* runWslShell(
        distro,
        `test -r ${quote(mounted.value)}\n`,
        LOCAL_PROBE_TIMEOUT,
        shellOptions,
      );
      if (accessible.transportFailure === null && accessible.exitCode === 0)
        return yield* upload(mounted.value);
    }

    // A distro with Windows drive mounts disabled still uses native WSL SSH for the upload.
    const staging = yield* runWslShell(
      distro,
      "mktemp -d /tmp/t3-ssh-upload.XXXXXXXX\n",
      LOCAL_PROBE_TIMEOUT,
      shellOptions,
    );
    const stage = staging.stdout.trim();
    if (staging.exitCode !== 0 || !/^\/tmp\/t3-ssh-upload\.[a-zA-Z0-9]+$/u.test(stage)) {
      return yield* wslUploadError(distro, "could not stage the runtime inside the distro.");
    }
    const archivePath = `${stage}/runtime.tar.gz`;
    return yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const copied = yield* runWslProcess(
        ["--distribution", distro, "--exec", "dd", `of=${archivePath}`, "bs=65536"],
        fs.stream(input.archivePath),
        timeout,
      );
      if (copied.transportFailure !== null || copied.exitCode !== 0) {
        return yield* wslUploadError(
          distro,
          "could not copy the runtime into the distro.",
          copied.exitCode,
          copied.stderr,
        );
      }
      return yield* upload(archivePath);
    }).pipe(
      Effect.ensuring(
        runWslShell(
          distro,
          `rm -f ${quote(archivePath)}; rmdir ${quote(stage)}\n`,
          LOCAL_PROBE_TIMEOUT,
          shellOptions,
        ),
      ),
    );
  });
