#!/usr/bin/env bash
# Build and publish the Windows x64 installer with the embedded Android ARM64 update.
# Parse the full workflow before executing it so edits can't shift Bash's read position mid-build.
{
set -euo pipefail
release_started=$SECONDS

if [[ ${1:-} == --help && $# == 1 ]]; then
  cat <<'HELP'
Usage: bash scripts/release-homelab.sh

Reads the release version and Android build number from
scripts/lib/tagged-source-version.ts. Run from WSL x64 with the repository's
dependencies, Linux Android SDK, JDK, and Rust cross-build tools.

Output: Windows Desktop and ../artifacts/t3code/<release-version>.
The Android APK is delivered inside the Windows installer.
Build output is streamed to stdout and saved in stage logs.
Android reuses the generated project, Gradle outputs, and Metro transform cache.
Desktop and WSL runtime preparation run in parallel with Android compilation.

Optional environment overrides:
  T3_RELEASE_DESKTOP_DIR    WSL path to the Windows Desktop
  T3_RELEASE_ARTIFACTS_DIR  Local release archive directory
  ANDROID_HOME            Linux Android SDK (defaults to ~/Android/Sdk)
  RUSTUP_TOOLCHAIN        Installed Rust toolchain with the Windows MSVC target
HELP
  exit 0
fi
if (( $# != 0 )); then
  printf 'Usage: bash scripts/release-homelab.sh [--help]\n' >&2
  exit 2
fi

die() { printf '%s\n' "$*" >&2; exit 1; }
# Keep prebuild fingerprints identical when the checkout is reached through a symlink.
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
cd "$repo"
if ! command -v vp >/dev/null && [[ -r "$HOME/.config/vite-plus/env" ]]; then
  source "$HOME/.config/vite-plus/env"
fi
node_version=$(python3 -c 'import json; print(json.load(open("package.json"))["engines"]["node"])')
pinned() { vp env exec --node "$node_version" -- "$@"; }

android_native_fingerprint() {
  local sort_locale=$1
  {
    printf 'Node %s\n' "$node_version"
    pinned ./node_modules/.bin/expo config --type prebuild --json | pinned node -e '
      const config = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      delete config._internal;
      delete config.android.version;
      delete config.android.versionCode;
      console.log(JSON.stringify(config));
    '
    git -C "$repo" ls-files --cached --others --exclude-standard -z -- \
      pnpm-lock.yaml pnpm-workspace.yaml .npmrc assets apps/mobile/app.config.ts \
      apps/mobile/package.json apps/mobile/assets apps/mobile/modules apps/mobile/plugins \
      scripts/lib/brand-assets.ts scripts/lib/public-config.ts |
      LC_ALL="$sort_locale" sort -zu |
      while IFS= read -r -d '' file; do
        if [[ -f "$repo/$file" ]]; then sha256sum -- "$repo/$file"; fi
      done
  } | sha256sum | cut -d ' ' -f 1
}

prepare_android() {
  local stamp=android/.homelab-release-prebuild
  local native_key release_key previous legacy_key prebuild_mode=--clean
  local prebuild_reason="no reusable Android project"
  native_key=$(android_native_fingerprint C)
  release_key="$native_key $APP_VERSION $T3CODE_ANDROID_VERSION_CODE"
  if [[ -x android/gradlew && -f android/app/build.gradle && -r $stamp ]]; then
    previous=$(<"$stamp")
    # Older HomeLab releases used the shell's collation order. Migrate the stamp
    # from the release terminal's en_US.UTF-8 order without wiping Gradle outputs.
    if [[ -n $previous && $previous != "$native_key "* ]]; then
      legacy_key=$(android_native_fingerprint en_US.UTF-8)
      if [[ $previous == "$legacy_key "* ]]; then
        previous="$native_key ${previous#* }"
        printf '%s\n' "$previous" >"$stamp"
      fi
    fi
    if [[ $previous == "$release_key" ]]; then
      printf 'Reusing the Android project for %s\n' "$APP_VERSION"
      return
    fi
    if [[ $previous == "$native_key "* ]]; then
      prebuild_mode=--no-clean
      prebuild_reason="release version changed"
    else
      prebuild_reason="native fingerprint changed"
    fi
  fi
  # A failed prebuild must not leave a marker for a partially generated project.
  if [[ -f $stamp ]]; then : >"$stamp"; fi
  printf 'Running Android prebuild %s (%s)\n' "$prebuild_mode" "$prebuild_reason"
  pinned ./node_modules/.bin/expo prebuild --platform android --no-install "$prebuild_mode"
  printf '%s\n' "$release_key" >"$stamp"
}

release=$(pinned node --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { homeLabRelease, resolveHomeLabSourceVersion } from "./scripts/lib/tagged-source-version.ts";
  const manifest = JSON.parse(readFileSync("./apps/server/package.json", "utf8"));
  console.log(resolveHomeLabSourceVersion(process.cwd(), manifest.version), homeLabRelease.androidVersionCode);
')
read -r APP_VERSION T3CODE_ANDROID_VERSION_CODE <<< "$release"
export APP_VERSION T3CODE_ANDROID_VERSION_CODE
export T3CODE_HOMELAB_BUILD_ONLY=1

powershell=$(command -v powershell.exe || printf '%s' /mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe)
windows_path() {
  local result
  result=$("$powershell" -NoProfile -NonInteractive -Command \
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new(\$false); $1" | tr -d '\r')
  wslpath -u "$result"
}

desktop_dir=${T3_RELEASE_DESKTOP_DIR:-}
if [[ -z $desktop_dir ]]; then
  desktop_dir=$(windows_path "[Environment]::GetFolderPath('DesktopDirectory')")
fi
artifacts_dir=${T3_RELEASE_ARTIFACTS_DIR:-"$repo/../artifacts/t3code"}
installer_name="T3-Code-$APP_VERSION-x64.exe"

export ANDROID_HOME=${ANDROID_HOME:-"${ANDROID_SDK_ROOT:-"$HOME/Android/Sdk"}"}

windows_target=x86_64-pc-windows-msvc
linux_target=x86_64-unknown-linux-gnu
if [[ -z ${RUSTUP_TOOLCHAIN:-} ]] && ! rustup target list --installed | grep -Fx "$windows_target" >/dev/null; then
  while read -r toolchain _; do
    if rustup target list --toolchain "$toolchain" --installed | grep -Fx "$windows_target" >/dev/null; then
      export RUSTUP_TOOLCHAIN="$toolchain"
      break
    fi
  done < <(rustup toolchain list)
fi
# Both the Gradle project and the desktop bundle are generated in this checkout.
exec 9>"$(git rev-parse --git-path homelab-release.lock)"
flock -n 9 || die "A release build is already running in this checkout."
umask 077
stage=$(mktemp -d "${TMPDIR:-/tmp}/t3-homelab-release.XXXXXX")
run_logged() {
  local log_name=$1 started=$SECONDS
  shift
  printf '\n--- %s ---\n' "$log_name"
  "$@" 2>&1 | tee "$stage/$log_name"
  printf '%s finished in %ss\n' "$log_name" "$((SECONDS - started))"
}
android_build_pid=
desktop_build_pid=
cleanup() {
  local build_pid
  for build_pid in "$android_build_pid" "$desktop_build_pid"; do
    if [[ -n $build_pid ]]; then kill -TERM -- "-$build_pid" 2>/dev/null || true; fi
  done
  for build_pid in "$android_build_pid" "$desktop_build_pid"; do
    if [[ -n $build_pid ]]; then wait "$build_pid" 2>/dev/null || true; fi
  done
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'printf "Build failed. Logs and staging files are in %s\n" "$stage" >&2' ERR
printf 'Building %s, Android versionCode %s. Logs in %s\n' \
  "$APP_VERSION" "$T3CODE_ANDROID_VERSION_CODE" "$stage"
mkdir -p "$stage/windows" "$stage/cli" "$stage/monitor"

prepare_release_android() (
  cd "$repo/apps/mobile"
  export APP_VARIANT=preview EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 EXPO_NO_GIT_STATUS=1
  prepare_android
)
build_android() (
  cd "$repo/apps/mobile/android"
  export APP_VARIANT=preview EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 EXPO_NO_GIT_STATUS=1
  local metro_cache=${EXPO_METRO_CACHE_OUTPUT_DIR:-"${XDG_CACHE_HOME:-$HOME/.cache}/t3code/metro-release"}
  # Expo export:embed ignores React Native's forced --reset-cache in CI mode.
  CI=1 EXPO_METRO_CACHE_OUTPUT_DIR="$metro_cache" \
    pinned ./gradlew --build-cache --console=plain --max-workers=4 :app:assembleRelease \
      -x :app:lintVitalRelease -PreactNativeArchitectures=arm64-v8a
)

runtime_archive="$stage/cli/t3-$APP_VERSION-linux-x64.tar.gz"
build_desktop_runtime() (
  local monitor_manifest=native/resource-monitor/Cargo.toml
  local monitor_output=native/resource-monitor/target
  run_logged monitor-linux.log cargo build --locked --release --manifest-path "$monitor_manifest" --target "$linux_target"
  run_logged monitor-windows.log cargo xwin build --locked --release --manifest-path "$monitor_manifest" --target "$windows_target"
  cp "$monitor_output/$linux_target/release/t3-resource-monitor" "$stage/monitor/"
  run_logged bundle.log pinned vp run build:desktop:bundle
  run_logged build-exe.log pinned node apps/server/scripts/cli.ts build-exe --verbose
  run_logged archive.log pinned node scripts/build-cli-archive.ts --platform linux --arch x64 --version "$APP_VERSION" \
    --resource-monitor-dir "$stage/monitor" --output-dir "$stage/cli"
)

run_logged android-prebuild.log prepare_release_android
printf 'Building Android ARM64 and preparing Desktop and WSL runtime in parallel\n'
# Give each job a process group so cancellation reaches its Gradle or Node launcher.
set -m
(set +m; run_logged android.log build_android) </dev/null &
android_build_pid=$!
(set +m; build_desktop_runtime) </dev/null &
desktop_build_pid=$!
android_status=0
wait "$android_build_pid" || android_status=$?
android_build_pid=
desktop_status=0
wait "$desktop_build_pid" || desktop_status=$?
desktop_build_pid=
set +m
(( android_status == 0 && desktop_status == 0 )) ||
  die "Build failed (Android $android_status, Desktop/WSL $desktop_status). Logs are in $stage."

apk="$repo/apps/mobile/android/app/build/outputs/apk/release/app-release.apk"

printf 'Packaging Desktop with the Android update and WSL runtime\n'
export T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR=1 T3CODE_DESKTOP_SIGNED=false T3CODE_DESKTOP_MOCK_UPDATES=false
# Keep raw NSIS resources in the log and omit their localized message definitions from stdout.
run_logged packaging.log pinned node scripts/build-desktop-artifact.ts --platform win --target nsis --arch x64 \
  --build-version "$APP_VERSION" --skip-build --wsl-runtime "$runtime_archive" --android-apk "$apk" \
  --output-dir "$stage/windows" --keep-stage --verbose |
  awk '!/^LangString[[:space:]]/ { print; fflush() }'
installer="$stage/windows/$installer_name"

update_manifest="$(windows_path "[Environment]::GetFolderPath('UserProfile')")/.t3/homelab-desktop-update.json"
python3 - "$installer" "$artifacts_dir/$APP_VERSION" "$desktop_dir" "$update_manifest" \
  "$APP_VERSION" "$(wslpath -w "$desktop_dir/$installer_name")" <<'PY'
import json
import os
import sys
import tempfile
from contextlib import ExitStack
from pathlib import Path

installer, archive, desktop, update_manifest = map(Path, sys.argv[1:5])
version, windows_installer = sys.argv[5:]
destinations = (archive, desktop)

staged = []
try:
    with installer.open("rb") as source, ExitStack() as copies:
        outputs = []
        for directory in dict.fromkeys(path.resolve() for path in destinations):
            directory.mkdir(parents=True, exist_ok=True)
            target = directory / installer.name
            output = copies.enter_context(
                tempfile.NamedTemporaryFile(dir=directory, prefix=".t3-release-", delete=False)
            )
            staged.append((Path(output.name), target))
            outputs.append(output)
        while chunk := source.read(4 * 1024 * 1024):
            for output in outputs:
                output.write(chunk)
    for temporary, target in staged:
        os.replace(temporary, target)
        print(target)
finally:
    for temporary, _ in staged:
        temporary.unlink(missing_ok=True)

update_manifest.parent.mkdir(parents=True, exist_ok=True)
with tempfile.NamedTemporaryFile(
    mode="w", encoding="utf-8", dir=update_manifest.parent, delete=False
) as pending:
    temporary = Path(pending.name)
    try:
        json.dump({"version": version, "installerPath": windows_installer}, pending)
        pending.close()
        os.replace(temporary, update_manifest)
    finally:
        temporary.unlink(missing_ok=True)
PY
printf 'Published %s in %ss. Android can update from the running Desktop app.\n' \
  "$APP_VERSION" "$((SECONDS - release_started))"
exit 0
}
