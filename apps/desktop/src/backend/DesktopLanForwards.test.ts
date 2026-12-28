// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch-in-effect -- Uses real sockets for the forwarded endpoints.
import * as NodeHttp from "node:http";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopLanForward } from "@t3tools/contracts/ipc";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import {
  HUB_PATH,
  HubEnvelope,
  HubReply,
  openHubMessage,
  readHubInvite,
  sealHubMessage,
} from "@t3tools/shared/mobileHub";
import * as Schema from "effect/Schema";
import * as Catalog from "../app/DesktopConnectionCatalogStore.ts";
import * as Config from "../app/DesktopConfig.ts";
import * as Policy from "../app/DesktopManagedPolicy.ts";
import * as Settings from "../settings/DesktopAppSettings.ts";
import * as Ssh from "../ssh/DesktopSshEnvironment.ts";
import * as Backends from "./DesktopBackendPool.ts";
import type { DesktopBackendStartConfig } from "./DesktopBackendManager.ts";
import * as Forwards from "./DesktopLanForwards.ts";
import * as Interfaces from "./DesktopNetworkInterfaces.ts";

vi.mock("electron", () => ({}));

const wslId = EnvironmentId.make("lan-test-wsl");
const sshId = EnvironmentId.make("lan-test-ssh");
const target = { alias: "lab", hostname: "lab", username: null, port: null };
const catalogDocument = {
  schemaVersion: 1,
  targets: [
    { _tag: "SshConnectionTarget", connectionId: "ssh", environmentId: sshId, label: "Lab" },
  ],
  profiles: [
    {
      _tag: "SshConnectionProfile",
      connectionId: "ssh",
      environmentId: sshId,
      label: "Lab",
      target,
    },
  ],
  credentials: [
    {
      connectionId: "ssh",
      credential: { _tag: "BearerConnectionCredential", token: "desktop-ssh" },
    },
    {
      connectionId: "local:ubuntu",
      credential: { _tag: "BearerConnectionCredential", token: "desktop-wsl" },
    },
  ],
  remoteDpopTokens: [],
  disabledEnvironmentIds: [] as EnvironmentId[],
};

const decodeEnvelope = Schema.decodeUnknownSync(HubEnvelope);
const decodeReply = Schema.decodeUnknownSync(HubReply);
const openFixture = Effect.fn("DesktopLanForwardsTest.openFixture")(function* (
  id: EnvironmentId,
  label: string,
  anonymous = false,
) {
  const server = NodeHttp.createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    if (_request.url === "/api/auth/mobile-session") {
      const expected = id === sshId ? "desktop-ssh" : "desktop-wsl";
      if (_request.headers.authorization !== "Bearer " + expected) {
        response.writeHead(401);
        response.end();
        return;
      }
      response.end(JSON.stringify({ type: "issued", token: "issued-" + id, expiresIn: 3600 }));
      return;
    }
    response.end(
      JSON.stringify({
        environmentId: id,
        label,
        serverVersion: "1.0.0",
        platform: { os: "linux", arch: "x64" },
        capabilities: { repositoryIdentity: true, unauthenticatedAccess: anonymous },
      }),
    );
  });
  const close = Effect.sync(() => {
    server.close();
    server.closeAllConnections();
  });
  yield* Effect.addFinalizer(() => close);
  yield* Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      }),
  );
  const address = server.address();
  if (address === null || typeof address === "string") {
    return yield* Effect.die("Expected an IPv4 test listener.");
  }
  return { url: new URL(`http://127.0.0.1:${address.port}`), close };
});

it.live("restores WSL and SSH ports and follows their replacement backends", () =>
  Effect.gen(function* () {
    const wsl = yield* openFixture(wslId, "WSL");
    const oldWsl = yield* openFixture(wslId, "Older WSL", true);
    const movedWsl = yield* openFixture(wslId, "Moved WSL");
    const ssh = yield* openFixture(sshId, "SSH");
    const reconnectedSsh = yield* openFixture(sshId, "Reconnected SSH");
    let revision = 0;
    let disabled = false;
    let sshUrl = ssh.url;
    // These are the only properties the forwarding manager reads from a ready instance.
    let wslConfig = {
      runningDistro: "Ubuntu",
      httpBaseUrl: wsl.url,
    } as DesktopBackendStartConfig;
    const withDependencies = Forwards.layer(null, {
      store: { now: () => 1000, load: async () => [], save: async () => {} },
      primaryToken: Effect.succeed("unused"),
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeHttpClient.layerUndici,
          Config.layerTest({}),
          Layer.mock(Policy.DesktopManagedPolicy)({ read: Effect.undefined }),
          Layer.mock(Catalog.DesktopConnectionCatalogStore)({
            revision: Effect.sync(() => revision),
            get: Effect.sync(() =>
              Option.some(
                JSON.stringify({
                  ...catalogDocument,
                  disabledEnvironmentIds: disabled ? [sshId] : [],
                }),
              ),
            ),
          }),
          Layer.mock(Interfaces.DesktopNetworkInterfaces)({
            read: Effect.succeed({
              // An isolated interface fixture. Both actual listeners stay on loopback.
              fixture: [{ address: "127.0.0.1", family: "IPv4", internal: false }],
            }),
          }),
          Layer.mock(Backends.DesktopBackendPool)({
            list: Effect.succeed([
              {
                id: "ubuntu",
                currentConfig: Effect.sync(() => Option.some(wslConfig)),
                snapshot: Effect.succeed({ ready: true }),
              } as Backends.DesktopBackendInstance,
            ]),
          }),
          Layer.mock(Ssh.DesktopSshEnvironment)({
            ensureEnvironment: (_target, options) =>
              Effect.sync(() => {
                assert.isTrue(options?.unattended);
                return { httpBaseUrl: sshUrl.href, wsBaseUrl: "", pairingToken: null, target };
              }),
          }),
        ),
      ),
    );
    const awaitChange = (
      service: Forwards.DesktopLanForwards["Service"],
      matches: (value: readonly DesktopLanForward[]) => Effect.Effect<boolean>,
    ) =>
      service.changes.pipe(
        Stream.filterEffect(matches),
        Stream.runHead,
        Effect.flatMap(Effect.fromOption),
      );
    const readLabel = (baseUrl: string) =>
      Effect.promise(() =>
        fetch(baseUrl)
          .then(async (res) => {
            const body: { readonly label: string } = await res.json();
            return body.label;
          })
          .catch(() => null),
      );
    const withPublisher = <A, E>(
      use: (service: Forwards.DesktopLanForwards["Service"]) => Effect.Effect<A, E>,
    ) =>
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* Forwards.DesktopLanForwards;
          yield* Effect.forkScoped(service.run);
          return yield* use(service);
        }).pipe(Effect.provide(withDependencies)),
      );

    const initial = yield* withPublisher((service) =>
      Effect.gen(function* () {
        const forwards = yield* awaitChange(service, (items) => Effect.succeed(items.length === 2));
        const { invite } = yield* service.mobileHub({ type: "invite" });
        const qr = readHubInvite(invite!.url)!;
        const key = "A".repeat(43);
        const post = async (message: HubEnvelope) => {
          // oxlint-disable-next-line effecttsgo/global-fetch -- Exercise the actual loopback control listener with the mobile fetch wire format.
          const response = await fetch(qr.origin + HUB_PATH, {
            method: "POST",
            body: JSON.stringify(message),
            headers: { "Content-Type": "application/json; charset=utf-8" },
          });
          assert.equal(response.status, 200);
          return decodeReply(
            openHubMessage(decodeEnvelope(await response.json()), key, message.nonce),
          );
        };
        yield* Effect.promise(() =>
          post(
            sealHubMessage(qr.id, qr.key, new Uint8Array(24), {
              type: "enroll",
              thumbprint: "C".repeat(43),
              key,
              name: "Android",
            }),
          ),
        );
        const sync = yield* Effect.promise(() =>
          post(
            sealHubMessage(qr.id, key, new Uint8Array(24).fill(1), {
              type: "sync",
              time: 1000,
              known: [],
            }),
          ),
        );
        assert.lengthOf(sync.grants, 2);
        for (const grant of sync.grants) {
          assert.equal(grant.token, "issued-" + grant.environmentId);
          assert.equal(
            forwards.find((f) => f.environmentId === grant.environmentId)?.url,
            "http://127.0.0.1:" + grant.port,
          );
        }
        const wslForward = forwards.find((item) => item.environmentId === wslId)!;
        const sshForward = forwards.find((item) => item.environmentId === sshId)!;
        assert.strictEqual(yield* readLabel(wslForward.url), "WSL");
        assert.strictEqual(yield* readLabel(sshForward.url), "SSH");
        wslConfig = { ...wslConfig, httpBaseUrl: movedWsl.url };
        sshUrl = reconnectedSsh.url;
        yield* ssh.close;
        yield* awaitChange(service, () =>
          readLabel(wslForward.url).pipe(Effect.map((label) => label === "Moved WSL")),
        );
        yield* awaitChange(service, () =>
          readLabel(sshForward.url).pipe(Effect.map((label) => label === "Reconnected SSH")),
        );
        return forwards.map(({ url }) => url).toSorted();
      }),
    );

    yield* withPublisher((service) =>
      Effect.gen(function* () {
        const restored = yield* awaitChange(service, (items) => Effect.succeed(items.length === 2));
        assert.deepEqual(restored.map(({ url }) => url).toSorted(), initial);
        const sshForward = restored.find((item) => item.environmentId === sshId)!;
        disabled = true;
        revision += 1;
        yield* awaitChange(service, (items) => Effect.succeed(items.length === 1));
        assert.isNull(yield* readLabel(sshForward.url));
        // During an upgrade an old backend must not be published to the LAN.
        wslConfig = { ...wslConfig, httpBaseUrl: oldWsl.url };
        yield* awaitChange(service, (items) => Effect.succeed(items.length === 0));
      }),
    );
  }).pipe(Effect.provide(Settings.layerTest())),
);
