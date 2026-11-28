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
dependencies, Linux Android SDK, JDK, Rust cross-build tools, and Windows Node.js.

Output: Windows Desktop and ../artifacts/t3code/<release-version>.
The Android APK is delivered inside the Windows installer.
Build and verification output is streamed to stdout and saved in stage logs.
Android reuses the generated project, Gradle outputs, and Metro transform cache.
Desktop and WSL runtime preparation run in parallel with Android compilation.

Optional environment overrides:
  T3_RELEASE_DESKTOP_DIR    WSL path to the Windows Desktop
  T3_RELEASE_ARTIFACTS_DIR  Local release archive directory
  T3_RELEASE_7ZIP          Path to 7zz or 7z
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
[[ $(uname -m) == x86_64 ]] || die "This release builds Windows and WSL x64 packages."
if ! command -v vp >/dev/null && [[ -r "$HOME/.config/vite-plus/env" ]]; then
  source "$HOME/.config/vite-plus/env"
fi
for dependency in vp cargo cargo-xwin rustup wslpath python3 flock; do
  command -v "$dependency" >/dev/null || die "Missing tool: $dependency"
done

node_version=$(python3 -c 'import json; print(json.load(open("package.json"))["engines"]["node"])')
pinned() { vp env exec --node "$node_version" -- "$@"; }

android_native_fingerprint() {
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
      sort -zu |
      while IFS= read -r -d '' file; do
        if [[ -f "$repo/$file" ]]; then sha256sum -- "$repo/$file"; fi
      done
  } | sha256sum | cut -d ' ' -f 1
}

prepare_android() {
  local stamp=android/.homelab-release-prebuild
  local native_key release_key previous= prebuild_mode=--clean
  native_key=$(android_native_fingerprint)
  release_key="$native_key $APP_VERSION $T3CODE_ANDROID_VERSION_CODE"
  if [[ -x android/gradlew && -f android/app/build.gradle && -r $stamp ]]; then
    previous=$(<"$stamp")
    if [[ $previous == "$release_key" ]]; then
      printf 'Reusing the Android project for %s\n' "$APP_VERSION"
      return
    fi
    if [[ $previous == "$native_key "* ]]; then prebuild_mode=--no-clean; fi
  fi
  # A failed prebuild must not leave a marker for a partially generated project.
  if [[ -f $stamp ]]; then : >"$stamp"; fi
  printf 'Running Android prebuild %s\n' "$prebuild_mode"
  pinned ./node_modules/.bin/expo prebuild --platform android --no-install "$prebuild_mode"
  printf '%s\n' "$release_key" >"$stamp"
}

release=$(pinned node --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { homeLabRelease, resolveHomeLabSourceVersion } from "./scripts/lib/tagged-source-version.ts";
  const manifest = JSON.parse(readFileSync("./apps/server/package.json", "utf8"));
  const version = resolveHomeLabSourceVersion(process.cwd(), manifest.version);
  if (version !== homeLabRelease.baseVersion + "-homelab." + homeLabRelease.revision) {
    throw new Error("Update the HomeLab release metadata for this upstream version first.");
  }
  console.log(version, homeLabRelease.androidVersionCode, homeLabRelease.androidSigningCertificateSha256);
')
read -r APP_VERSION T3CODE_ANDROID_VERSION_CODE android_cert <<< "$release"
[[ $APP_VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+-homelab\.[1-9][0-9]*$ &&
   $T3CODE_ANDROID_VERSION_CODE =~ ^[1-9][0-9]*$ &&
   $android_cert =~ ^[0-9a-f]{64}$ ]] || die "Invalid HomeLab release metadata."
export APP_VERSION T3CODE_ANDROID_VERSION_CODE

powershell=$(command -v powershell.exe || printf '%s' /mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe)
[[ -x $powershell ]] || die "Windows PowerShell is unavailable from WSL."
windows_path() {
  local result
  result=$("$powershell" -NoProfile -NonInteractive -Command \
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new(\$false); $1" | tr -d '\r')
  [[ -n $result ]] || die "Windows did not return a path for: $1"
  wslpath -u "$result"
}

desktop_dir=${T3_RELEASE_DESKTOP_DIR:-}
if [[ -z $desktop_dir ]]; then
  desktop_dir=$(windows_path "[Environment]::GetFolderPath('DesktopDirectory')")
fi
[[ -d $desktop_dir && -w $desktop_dir ]] || die "Windows Desktop is not writable: $desktop_dir"
artifacts_dir=${T3_RELEASE_ARTIFACTS_DIR:-"$repo/../artifacts/t3code"}
installer_name="T3-Code-$APP_VERSION-x64.exe"
[[ ! -e "$desktop_dir/$installer_name" && ! -e "$artifacts_dir/$APP_VERSION/$installer_name" ]] ||
  die "An installer for $APP_VERSION already exists. Check the release metadata before publishing."

export ANDROID_HOME=${ANDROID_HOME:-"${ANDROID_SDK_ROOT:-"$HOME/Android/Sdk"}"}
sdk_tools=${T3CODE_ANDROID_BUILD_TOOLS_DIR:-}
if [[ -z $sdk_tools && -d "$ANDROID_HOME/build-tools" ]]; then
  aapt=$(find "$ANDROID_HOME/build-tools" -mindepth 2 -maxdepth 2 -type f -name aapt2 |
    sort -V | tail -n 1)
  if [[ -n $aapt ]]; then sdk_tools=$(dirname -- "$aapt"); fi
fi
[[ -x "$sdk_tools/aapt2" && -x "$sdk_tools/apksigner" ]] ||
  die "Android SDK Build Tools are missing under $ANDROID_HOME."
export T3CODE_ANDROID_BUILD_TOOLS_DIR="$sdk_tools"

sevenzip=${T3_RELEASE_7ZIP:-}
if [[ -z $sevenzip ]]; then
  sevenzip=$(command -v 7zz || command -v 7z || true)
fi
if [[ -z $sevenzip && -d "$HOME/.cache/electron-builder" ]]; then
  sevenzip=$(find "$HOME/.cache/electron-builder" -type f -name 7zz -executable | sort -V | tail -n 1)
fi
[[ -x $sevenzip ]] || die "7-Zip is required to verify the installer. Set T3_RELEASE_7ZIP if needed."
windows_node=$(windows_path '(Get-Command node.exe -ErrorAction Stop).Source')
windows_temp=$(windows_path '[IO.Path]::GetTempPath()')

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
rustup target list --installed | grep -Fx "$windows_target" >/dev/null ||
  die "The selected Rust toolchain needs the $windows_target target."

# Both the Gradle project and the desktop bundle are generated in this checkout.
exec 9>"$(git rev-parse --git-path homelab-release.lock)"
flock -n 9 || die "A release build is already running in this checkout."
source_state() {
  git rev-parse HEAD
  git diff --binary HEAD | sha256sum
}
source_before=$(source_state)
umask 077
stage=$(mktemp -d "${TMPDIR:-/tmp}/t3-homelab-release.XXXXXX")
run_logged() {
  local log_name=$1 started=$SECONDS
  shift
  printf '\n--- %s ---\n' "$log_name"
  "$@" 2>&1 | tee "$stage/$log_name"
  printf '%s finished in %ss\n' "$log_name" "$((SECONDS - started))"
}
windows_stage=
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
  if [[ -n $windows_stage ]]; then
    python3 -c 'import shutil, sys; shutil.rmtree(sys.argv[1])' "$windows_stage"
  fi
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
    pinned ./gradlew --build-cache --console=plain --max-workers=4 :app:assembleRelease -PreactNativeArchitectures=arm64-v8a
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
  run_logged wsl-smoke.log pinned node scripts/smoke-cli-archive.ts \
    --archive "$runtime_archive" --expect-version "$APP_VERSION"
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

apk="$stage/t3-code.apk"
cp apps/mobile/android/app/build/outputs/apk/release/app-release.apk "$apk"
run_logged apk-badging.log "$sdk_tools/aapt2" dump badging "$apk"
grep -F "package: name='com.t3tools.t3code.preview' versionCode='$T3CODE_ANDROID_VERSION_CODE' versionName='$APP_VERSION'" "$stage/apk-badging.log" >/dev/null
grep -Fx "application-label:'T3 Code'" "$stage/apk-badging.log" >/dev/null
grep -Fx "native-code: 'arm64-v8a'" "$stage/apk-badging.log" >/dev/null
run_logged apk-manifest.log "$sdk_tools/aapt2" dump xmltree --file AndroidManifest.xml "$apk"
grep -A1 'expo.modules.updates.ENABLED' "$stage/apk-manifest.log" | grep -F '=false' >/dev/null
grep -A1 'expo.modules.updates.EXPO_UPDATES_CHECK_ON_LAUNCH' "$stage/apk-manifest.log" | grep -F '"NEVER"' >/dev/null
grep -F 'android.permission.REQUEST_INSTALL_PACKAGES' "$stage/apk-manifest.log" >/dev/null
run_logged apk-signature.log "$sdk_tools/apksigner" verify --print-certs "$apk"
grep -F "certificate SHA-256 digest: $android_cert" "$stage/apk-signature.log" >/dev/null ||
  die "The APK signer differs from the Android update signing certificate. See $stage/apk-signature.log."

printf 'Packaging Desktop with the Android update and WSL runtime\n'
export T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR=1 T3CODE_DESKTOP_SIGNED=false T3CODE_DESKTOP_MOCK_UPDATES=false
run_logged packaging.log pinned node scripts/build-desktop-artifact.ts --platform win --target nsis --arch x64 \
  --build-version "$APP_VERSION" --skip-build --wsl-runtime "$runtime_archive" --android-apk "$apk" \
  --output-dir "$stage/windows" --keep-stage --verbose
installer="$stage/windows/$installer_name"

printf 'Verifying the installer and the embedded update\n'
run_logged installer-test.log "$sevenzip" t -bsp0 "$installer"
payload="$stage/app-64.7z"
printf 'Extracting and checking the installer payload\n'
(
  "$sevenzip" x -so "$installer" '$PLUGINSDIR/app-64.7z' >"$payload"
) 2>&1 | tee "$stage/payload-extract.log"
run_logged payload-test.log "$sevenzip" t -bsp0 "$payload"
resources="$stage/verified-resources"
mkdir -p "$resources/android-update"
(
  "$sevenzip" x -so "$payload" resources/android-update/t3-code.apk >"$resources/android-update/t3-code.apk"
  "$sevenzip" x -so "$payload" resources/android-update/release.json >"$resources/android-update/release.json"
  cmp "$apk" "$resources/android-update/t3-code.apk"
  "$sevenzip" x -so "$payload" resources/wsl-runtime.tar.gz | cmp "$runtime_archive" -
  printf 'Embedded APK and WSL runtime match the build outputs\n'
) 2>&1 | tee "$stage/payload-contents.log"
(
  cd "$repo/apps/desktop"
  pinned node --input-type=module - "$resources" <<'JS'
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as Services from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { readBundledRelease, listen } from "./src/updates/DesktopAndroidUpdate.ts";
import { ANDROID_UPDATE_MANIFEST_PATH, androidUpdateApkPath } from "@t3tools/shared/androidUpdate";

await Effect.runPromise(Effect.gen(function* () {
  const publication = yield* readBundledRelease(process.argv[2]);
  assert(publication, "The installer does not contain an Android update.");
  const server = yield* Effect.acquireRelease(
    listen({ host: "127.0.0.1", port: 0, publication }),
    ({ close }) => Effect.sync(close),
  );
  yield* Effect.promise(async () => {
    const metadata = await fetch(server.url + ANDROID_UPDATE_MANIFEST_PATH, { signal: AbortSignal.timeout(10000) });
    assert(metadata.ok);
    const release = await metadata.json();
    assert.equal(release.versionCode, Number(process.env.T3CODE_ANDROID_VERSION_CODE));
    assert.equal(release.versionName, process.env.APP_VERSION);
    const apk = await fetch(server.url + androidUpdateApkPath(release), { signal: AbortSignal.timeout(30000) });
    assert(apk.ok && apk.body);
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of apk.body) {
      bytes += chunk.byteLength;
      hash.update(chunk);
    }
    assert.equal(bytes, release.size);
    assert.equal(hash.digest("hex"), release.sha256);
    console.log("Android update download verified", release.versionName, release.versionCode, bytes, "bytes");
  });
}).pipe(Effect.scoped, Effect.provide(Services.layer)));
JS
) 2>&1 | tee "$stage/android-update-smoke.log"

windows_stage=$(mktemp -d "${windows_temp%/}/t3-release-verify.XXXXXX")
run_logged windows-verifier-build.log pinned scripts/node_modules/.bin/esbuild scripts/verify-windows-desktop-artifact.ts \
  --bundle --platform=node --format=esm --target=node24 --define:import.meta.main=false \
  --banner:js="import{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);" \
  --outfile="$windows_stage/verify.mjs"
run_logged windows-extract.log "$sevenzip" x -y -bsp0 "-o$windows_stage/app" "$payload"
(
  cd "$repo/scripts"
  pinned node --input-type=module -e '
    import assert from "node:assert/strict";
    import { extractFile } from "@electron/asar";
    const manifest = JSON.parse(extractFile(process.argv[1], "package.json"));
    assert.equal(manifest.version, process.env.APP_VERSION);
    console.log("Windows installer version verified", manifest.version);
  ' "$windows_stage/app/resources/app.asar"
) 2>&1 | tee "$stage/windows-version.log"
(
  cd "$windows_stage"
  timeout 120s "$windows_node" "$(wslpath -w "$windows_stage/verify.mjs")" \
    --app-dir "$(wslpath -w "$windows_stage/app")" --arch x64 --build-version "$APP_VERSION" --verbose
) 2>&1 | tee "$stage/windows-native.log"

[[ $(source_state) == "$source_before" ]] || die "The source changed during the build. Verified installer: $installer"
python3 - "$installer" "$artifacts_dir/$APP_VERSION" "$desktop_dir" <<'PY'
import hashlib
import os
import shutil
import sys
import tempfile
from pathlib import Path

installer, *destinations = map(Path, sys.argv[1:])

def digest(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()

checksum = digest(installer)
staged = []
try:
    for directory in dict.fromkeys(path.resolve() for path in destinations):
        directory.mkdir(parents=True, exist_ok=True)
        target = directory / installer.name
        if target.exists():
            raise FileExistsError(target)
        with tempfile.NamedTemporaryFile(dir=directory, prefix=".t3-release-", delete=False) as output:
            temporary = Path(output.name)
            staged.append((temporary, target))
            with installer.open("rb") as source:
                shutil.copyfileobj(source, output, length=4 * 1024 * 1024)
        if digest(temporary) != checksum:
            raise RuntimeError(f"Copy checksum mismatch: {target}")
    for temporary, target in staged:
        # Publish atomically without replacing a file created by a concurrent release.
        os.link(temporary, target)
        print(target)
finally:
    for temporary, _ in staged:
        temporary.unlink(missing_ok=True)
print("SHA-256", checksum)
PY
printf 'Published %s in %ss. Android can update from the running Desktop app.\n' \
  "$APP_VERSION" "$((SECONDS - release_started))"
exit 0
}
