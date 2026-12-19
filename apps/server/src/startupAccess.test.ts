import type * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { ServerDirectEndpoint } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "./config.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import {
  headlessServeOutput,
  loopbackUrlHostForAddress,
  resolveHeadlessConnectionString,
  resolveLocalOrigin,
} from "./startupAccess.ts";

const ipv4 = (address: string, internal = false): NodeOS.NetworkInterfaceInfo => ({
  address,
  netmask: "255.255.255.0",
  family: "IPv4",
  mac: "00:00:00:00:00:00",
  internal,
  cidr: `${address}/24`,
});

it("resolves wildcard hosts to a concrete external interface when one is available", () => {
  const connectionString = resolveHeadlessConnectionString("0.0.0.0", 3773, {
    interfaces: { en0: [ipv4("192.168.1.42")], lo0: [ipv4("127.0.0.1", true)] },
    platform: "linux",
  });

  expect(connectionString).toBe("http://192.168.1.42:3773");
});

it("skips public and container addresses for a private-network listener", () => {
  const interfaces = {
    eth0: [ipv4("203.0.113.7")],
    docker0: [ipv4("172.17.0.1")],
    bridge200: [ipv4("192.168.64.1")],
    eth1: [ipv4("10.0.0.5")],
  };

  expect(resolveHeadlessConnectionString("0.0.0.0", 3773, { interfaces, platform: "linux" })).toBe(
    "http://203.0.113.7:3773",
  );
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      interfaces,
      privateNetworkOnly: true,
      platform: "linux",
    }),
  ).toBe("http://10.0.0.5:3773");
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      interfaces: { eth0: [ipv4("203.0.113.7")] },
      privateNetworkOnly: true,
      platform: "linux",
    }),
  ).toBe("http://127.0.0.1:3773");
});

it("pairs over a br-* host bridge only when no other LAN address exists", () => {
  const options = { privateNetworkOnly: true, platform: "linux" as const };
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      ...options,
      interfaces: { "br-3f2a1b4c5d6e": [ipv4("172.18.0.1")], "br-lan": [ipv4("192.168.10.20")] },
    }),
  ).toBe("http://192.168.10.20:3773");
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      ...options,
      interfaces: { "br-test": [ipv4("10.99.0.1")], eth0: [ipv4("192.168.1.42")] },
    }),
  ).toBe("http://192.168.1.42:3773");
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      platform: "linux",
      interfaces: { "br-lan": [ipv4("192.168.10.20")], docker0: [ipv4("172.17.0.1")] },
    }),
  ).toBe("http://192.168.10.20:3773");
});

it("pairs over 198.18.0.0/15 TUN addresses only when no other external IPv4 exists", () => {
  const interfaces = {
    Mihomo: [ipv4("198.18.0.1")],
    utun40: [ipv4("198.19.2.2")],
    Ethernet: [ipv4("192.168.1.3")],
  };

  expect(resolveHeadlessConnectionString("0.0.0.0", 3773, { interfaces, platform: "win32" })).toBe(
    "http://192.168.1.3:3773",
  );
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      interfaces,
      privateNetworkOnly: true,
      platform: "win32",
    }),
  ).toBe("http://192.168.1.3:3773");
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      interfaces: { Mihomo: [ipv4("198.18.0.1")] },
      platform: "win32",
    }),
  ).toBe("http://198.18.0.1:3773");
  expect(
    resolveHeadlessConnectionString("198.18.0.1", 3773, {
      interfaces,
      platform: "win32",
    }),
  ).toBe("http://198.18.0.1:3773");
});

it("names the bound loopback address instead of localhost", () => {
  const options = { interfaces: {}, platform: "linux" as const };
  expect(resolveHeadlessConnectionString(undefined, 3773, options)).toBe("http://127.0.0.1:3773");
  expect(resolveHeadlessConnectionString("::", 3773, options)).toBe("http://[::1]:3773");
  expect(resolveLocalOrigin(undefined, 3773)).toBe("http://127.0.0.1:3773");
  expect(resolveLocalOrigin("0.0.0.0", 3773)).toBe("http://127.0.0.1:3773");
  expect(resolveLocalOrigin("[::]", 3773)).toBe("http://[::1]:3773");
  expect(resolveLocalOrigin("192.168.1.42", 3773)).toBe("http://192.168.1.42:3773");
});

it("prefers a LAN address over a tailnet one for a private-network pairing URL", () => {
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      interfaces: { tailscale0: [ipv4("100.101.102.103")], en0: [ipv4("192.168.1.42")] },
      privateNetworkOnly: true,
      platform: "linux",
    }),
  ).toBe("http://192.168.1.42:3773");
});

it("skips Windows VirtualBox and VMware host-only adapters for a private-network listener", () => {
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      interfaces: {
        "VirtualBox Host-Only Network": [{ ...ipv4("192.168.56.1"), mac: "0a:00:27:00:00:0a" }],
        "VMware Network Adapter VMnet8": [{ ...ipv4("192.168.159.1"), mac: "00:50:56:c0:00:08" }],
        "Wi-Fi": [{ ...ipv4("192.168.1.20"), mac: "3c:22:fb:12:34:56" }],
      },
      privateNetworkOnly: true,
      platform: "win32",
    }),
  ).toBe("http://192.168.1.20:3773");
});

it("skips NixOS container and systemd-nspawn veths for a private-network pairing URL", () => {
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      interfaces: { "ve-jellyfin": [ipv4("192.168.53.193")], eth0: [ipv4("192.168.0.18")] },
      privateNetworkOnly: true,
      platform: "linux",
    }),
  ).toBe("http://192.168.0.18:3773");
});

it("targets the bound interface when the listener binds a specific address", () => {
  const hostFor = (ip: string) =>
    loopbackUrlHostForAddress(NetAddress.inetAddressFromIpStringUnsafe(ip, 3773));

  expect(hostFor("0.0.0.0")).toBe("127.0.0.1");
  expect(hostFor("::")).toBe("127.0.0.1");
  expect(hostFor("::1")).toBe("[::1]");
  expect(hostFor("127.0.0.1")).toBe("127.0.0.1");
  expect(hostFor("127.0.0.2")).toBe("127.0.0.2");
  expect(hostFor("100.101.102.103")).toBe("100.101.102.103");
});

describe("headlessServeOutput", () => {
  const layerHttpServer = Layer.succeed(
    HttpServer.HttpServer,
    HttpServer.make({
      address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
      serve: () => Effect.void,
    }),
  );

  const layerHeadlessServe = (options?: {
    readonly configOverrides?: Partial<ServerConfig.ServerConfig["Service"]>;
    readonly resolveEndpoints?: () => Effect.Effect<ReadonlyArray<ServerDirectEndpoint>>;
  }) => {
    const resolveEndpoints = options?.resolveEndpoints ?? (() => Effect.succeed([]));
    const layerConfig = Layer.effect(
      ServerConfig.ServerConfig,
      Effect.map(ServerConfig.ServerConfig, (config) => ({
        ...config,
        ...options?.configOverrides,
      })),
    ).pipe(
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3code-startup-access-test-",
        }).pipe(Layer.provide(NodeServices.layer)),
      ),
    );
    return Layer.mergeAll(
      layerConfig,
      layerHttpServer,
      NodeServices.layer,
      Layer.succeed(
        DirectEndpoints.DirectEndpoints,
        DirectEndpoints.DirectEndpoints.of({
          resolve: resolveEndpoints,
          resolveAvailable: resolveEndpoints,
        }),
      ),
    );
  };

  it.effect.each([false, true])(
    "prints a direct address without pairing credentials (service: %s)",
    (serviceManaged) =>
      Effect.gen(function* () {
        const text = yield* headlessServeOutput({ serviceManaged }).pipe(
          Effect.provide(layerHeadlessServe()),
        );
        expect(text).toContain("Address: http://127.0.0.1:3773");
        expect(text).not.toMatch(/token|pairing|\bt3 pair\b/i);
        expect(/[█▄▀]/u.test(text)).toBe(!serviceManaged);
      }),
  );

  it.effect("waits for Tailscale Serve setup before reading the Serve address", () =>
    Effect.gen(function* () {
      const servedUrl = "https://devbox.tail1234.ts.net:8443/";
      let resolved = 0;
      const published = yield* Deferred.make<boolean>();
      const fiber = yield* headlessServeOutput({
        serviceManaged: false,
        awaitTailscaleServePublished: Deferred.await(published),
      }).pipe(
        Effect.provide(
          layerHeadlessServe({
            configOverrides: { tailscaleServeEnabled: true, tailscaleServePort: 8443 },
            resolveEndpoints: () =>
              Effect.sync(() => {
                resolved += 1;
                return [{ kind: "tailnet", httpBaseUrl: servedUrl }];
              }),
          }),
        ),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("10 minutes");
      expect(fiber.pollUnsafe()).toBeUndefined();
      expect(resolved).toBe(0);

      yield* Deferred.succeed(published, true);
      const text = yield* Fiber.join(fiber);
      expect(text).toContain("Address: https://devbox.tail1234.ts.net:8443\n");
      expect(text).not.toMatch(/token|pairing|\bt3 pair\b/i);
    }),
  );

  it.effect("prints the bound address when Tailscale Serve setup did not publish", () =>
    Effect.gen(function* () {
      let resolved = 0;
      const text = yield* headlessServeOutput({
        serviceManaged: false,
        awaitTailscaleServePublished: Effect.succeed(false),
      }).pipe(
        Effect.provide(
          layerHeadlessServe({
            configOverrides: { tailscaleServeEnabled: true, tailscaleServePort: 8443 },
            resolveEndpoints: () =>
              Effect.sync(() => {
                resolved += 1;
                return [{ kind: "tailnet", httpBaseUrl: "https://devbox.tail1234.ts.net:8443/" }];
              }),
          }),
        ),
      );
      expect(resolved).toBe(0);
      expect(text).toContain("Address: http://127.0.0.1:3773\n");
    }),
  );
});
