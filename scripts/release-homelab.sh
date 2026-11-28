#!/usr/bin/env bash
# Build and publish the Windows x64 installer with the embedded Android ARM64 update.
set -euo pipefail

if [[ ${1:-} == --help && $# == 1 ]]; then
  cat <<'HELP'
Usage: bash scripts/release-homelab.sh

Reads the release version and Android build number from
scripts/lib/tagged-source-version.ts. Run from WSL x64 with the repository's
dependencies, Linux Android SDK, JDK, Rust cross-build tools, and Windows Node.js.

Output: Windows Desktop and ../artifacts/t3code/<release-version>.
The Android APK is delivered inside the Windows installer.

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
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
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
windows_stage=
cleanup() {
  if [[ -n $windows_stage ]]; then
    python3 -c 'import shutil, sys; shutil.rmtree(sys.argv[1])' "$windows_stage"
  fi
}
trap cleanup EXIT
trap 'printf "Build failed. Logs and staging files are in %s\n" "$stage" >&2' ERR
printf 'Building %s, Android versionCode %s. Logs in %s\n' \
  "$APP_VERSION" "$T3CODE_ANDROID_VERSION_CODE" "$stage"
mkdir -p "$stage/windows" "$stage/cli" "$stage/monitor"

printf 'Building Android ARM64\n'
(
  cd "$repo/apps/mobile"
  export APP_VARIANT=preview EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 EXPO_NO_GIT_STATUS=1
  pinned ./node_modules/.bin/expo prebuild --platform android --no-install
  cd android
  pinned ./gradlew --console=plain --max-workers=4 :app:assembleRelease -PreactNativeArchitectures=arm64-v8a
) >"$stage/android.log" 2>&1
apk="$stage/t3-code.apk"
cp apps/mobile/android/app/build/outputs/apk/release/app-release.apk "$apk"
"$sdk_tools/aapt2" dump badging "$apk" >"$stage/apk-badging.log"
grep -F "package: name='com.t3tools.t3code.preview' versionCode='$T3CODE_ANDROID_VERSION_CODE' versionName='$APP_VERSION'" "$stage/apk-badging.log" >/dev/null
grep -Fx "application-label:'T3 Code'" "$stage/apk-badging.log" >/dev/null
grep -Fx "native-code: 'arm64-v8a'" "$stage/apk-badging.log" >/dev/null
"$sdk_tools/aapt2" dump xmltree --file AndroidManifest.xml "$apk" >"$stage/apk-manifest.log"
grep -A1 'expo.modules.updates.ENABLED' "$stage/apk-manifest.log" | grep -F '=false' >/dev/null
grep -A1 'expo.modules.updates.EXPO_UPDATES_CHECK_ON_LAUNCH' "$stage/apk-manifest.log" | grep -F '"NEVER"' >/dev/null
grep -F 'android.permission.REQUEST_INSTALL_PACKAGES' "$stage/apk-manifest.log" >/dev/null
"$sdk_tools/apksigner" verify --print-certs "$apk" >"$stage/apk-signature.log"
grep -F "certificate SHA-256 digest: $android_cert" "$stage/apk-signature.log" >/dev/null ||
  die "The APK signer differs from the Android update signing certificate. See $stage/apk-signature.log."

printf 'Building Desktop and its WSL runtime\n'
monitor_manifest=native/resource-monitor/Cargo.toml
monitor_output=native/resource-monitor/target
cargo build --locked --release --manifest-path "$monitor_manifest" --target "$linux_target" >"$stage/monitor-linux.log" 2>&1
cargo xwin build --locked --release --manifest-path "$monitor_manifest" --target "$windows_target" >"$stage/monitor-windows.log" 2>&1
cp "$monitor_output/$linux_target/release/t3-resource-monitor" "$stage/monitor/"
pinned vp run build:desktop:bundle >"$stage/bundle.log" 2>&1
pinned node apps/server/scripts/cli.ts build-exe >"$stage/build-exe.log" 2>&1
pinned node scripts/build-cli-archive.ts --platform linux --arch x64 --version "$APP_VERSION" \
  --resource-monitor-dir "$stage/monitor" --output-dir "$stage/cli" >"$stage/archive.log" 2>&1
runtime_archive="$stage/cli/t3-$APP_VERSION-linux-x64.tar.gz"
pinned node scripts/smoke-cli-archive.ts --archive "$runtime_archive" --expect-version "$APP_VERSION" \
  >"$stage/wsl-smoke.log" 2>&1
export T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR=1 T3CODE_DESKTOP_SIGNED=false T3CODE_DESKTOP_MOCK_UPDATES=false
pinned node scripts/build-desktop-artifact.ts --platform win --target nsis --arch x64 \
  --build-version "$APP_VERSION" --skip-build --wsl-runtime "$runtime_archive" --android-apk "$apk" \
  --output-dir "$stage/windows" --keep-stage >"$stage/packaging.log" 2>&1
installer="$stage/windows/$installer_name"

printf 'Verifying the installer and the embedded update\n'
"$sevenzip" t -bsp0 "$installer" >"$stage/installer-test.log"
payload="$stage/app-64.7z"
"$sevenzip" x -so "$installer" '$PLUGINSDIR/app-64.7z' >"$payload"
"$sevenzip" t -bsp0 "$payload" >"$stage/payload-test.log"
resources="$stage/verified-resources"
mkdir -p "$resources/android-update"
"$sevenzip" x -so "$payload" resources/android-update/t3-code.apk >"$resources/android-update/t3-code.apk"
"$sevenzip" x -so "$payload" resources/android-update/release.json >"$resources/android-update/release.json"
cmp "$apk" "$resources/android-update/t3-code.apk"
"$sevenzip" x -so "$payload" resources/wsl-runtime.tar.gz | cmp "$runtime_archive" -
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
  });
}).pipe(Effect.scoped, Effect.provide(Services.layer)));
JS
) >"$stage/android-update-smoke.log" 2>&1

windows_stage=$(mktemp -d "${windows_temp%/}/t3-release-verify.XXXXXX")
pinned scripts/node_modules/.bin/esbuild scripts/verify-windows-desktop-artifact.ts \
  --bundle --platform=node --format=esm --target=node24 --define:import.meta.main=false \
  --banner:js="import{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);" \
  --outfile="$windows_stage/verify.mjs" >"$stage/windows-verifier-build.log" 2>&1
"$sevenzip" x -y -bsp0 "-o$windows_stage/app" "$payload" >"$stage/windows-extract.log"
(
  cd "$repo/scripts"
  pinned node --input-type=module -e '
    import assert from "node:assert/strict";
    import { extractFile } from "@electron/asar";
    const manifest = JSON.parse(extractFile(process.argv[1], "package.json"));
    assert.equal(manifest.version, process.env.APP_VERSION);
  ' "$windows_stage/app/resources/app.asar"
) >"$stage/windows-version.log" 2>&1
(
  cd "$windows_stage"
  timeout 120s "$windows_node" "$(wslpath -w "$windows_stage/verify.mjs")" \
    --app-dir "$(wslpath -w "$windows_stage/app")" --arch x64 --build-version "$APP_VERSION"
) >"$stage/windows-native.log" 2>&1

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
printf 'Published %s. Android can update from the running Desktop app.\n' "$APP_VERSION"
