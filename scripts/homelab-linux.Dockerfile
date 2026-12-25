ARG UBUNTU_IMAGE=ubuntu:24.04
FROM ${UBUNTU_IMAGE} AS builder
WORKDIR /build
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    build-essential ca-certificates curl git libatomic1 patchelf python3 xz-utils \
    && rm -rf /var/lib/apt/lists/*

ENV PATH="/root/.cargo/bin:/build/node_modules/.bin:$PATH"
RUN curl -fsSL https://sh.rustup.rs -o /tmp/rustup-init.sh \
    && sh /tmp/rustup-init.sh -y --profile minimal --default-toolchain 1.95.0
COPY native/resource-monitor native/resource-monitor
RUN cargo build --locked --release --manifest-path native/resource-monitor/Cargo.toml \
    && install -D native/resource-monitor/target/release/t3-resource-monitor /monitor/t3-resource-monitor

ARG NODE_VERSION
ARG LINUX_ARCH
RUN base="https://nodejs.org/dist/v${NODE_VERSION}" \
    && file="node-v${NODE_VERSION}-linux-${LINUX_ARCH}.tar.xz" \
    && curl -fsSLO "$base/$file" && curl -fsSLO "$base/SHASUMS256.txt" \
    && sha256sum --check --ignore-missing SHASUMS256.txt \
    && tar -xJf "$file" -C /usr/local --strip-components=1 && rm "$file" SHASUMS256.txt

COPY package.json ./
RUN --mount=type=secret,id=registry \
    npm install --registry="$(cat /run/secrets/registry)" -g "$(node -p 'require("./package.json").packageManager')"
COPY . .
RUN --mount=type=secret,id=registry --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm_config_registry="$(cat /run/secrets/registry)" pnpm --filter @t3tools/monorepo --filter t3... --filter @t3tools/scripts... install --frozen-lockfile --ignore-scripts
ARG APP_VERSION
RUN node apps/server/scripts/cli.ts build-exe --verbose
RUN --mount=type=secret,id=registry --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm_config_registry="$(cat /run/secrets/registry)" node scripts/build-cli-archive.ts \
      --platform linux --arch "$LINUX_ARCH" --version "$APP_VERSION" --resource-monitor-dir /monitor --output-dir /out \
    && node scripts/smoke-cli-archive.ts --archive "/out/t3-$APP_VERSION-linux-$LINUX_ARCH.tar.gz" --expect-version "$APP_VERSION"

FROM scratch
COPY --from=builder /out/ /
