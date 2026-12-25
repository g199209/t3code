#!/usr/bin/env bash
# Bootstrap the repository-pinned tools without changing system defaults.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

node_version=$(node -p 'require("./package.json").engines.node')
package_manager=$(node -p 'require("./package.json").packageManager')
export pnpm_config_registry="${pnpm_config_registry:-$(npm config get registry)}"

if [[ $(node -v) != "v$node_version" || $(pnpm --version 2>/dev/null || true) != "${package_manager#pnpm@}" ]]; then
  tools="${XDG_CACHE_HOME:-$HOME/Library/Caches}/t3code/release/$node_version-$package_manager"
  if [[ ! -x "$tools/node_modules/.bin/node" || ! -x "$tools/node_modules/.bin/pnpm" ]]; then
    npm install --prefix "$tools" --no-audit --no-fund "node@$node_version" "$package_manager"
  fi
  export PATH="$tools/node_modules/.bin:$PATH"
fi

if [[ ! -x node_modules/.bin/vp ]]; then
  pnpm install --frozen-lockfile
fi
export PATH="$PWD/node_modules/.bin:$PATH"
if [[ $# == 0 ]]; then
  export SDKROOT="${SDKROOT:-$(xcrun --show-sdk-path)}"
  export CPLUS_INCLUDE_PATH="$SDKROOT/usr/include/c++/v1${CPLUS_INCLUDE_PATH:+:$CPLUS_INCLUDE_PATH}"
  if ! rustc --version | awk -F '[ .]' '$2 > 1 || ($2 == 1 && $3 >= 95) { ok=1 } END { exit !ok }'; then
    export RUSTUP_TOOLCHAIN=1.95.0
    rustup toolchain install "$RUSTUP_TOOLCHAIN" --profile minimal --no-self-update
  fi
fi
exec node scripts/release-homelab-mac.ts "$@"
