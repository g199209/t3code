import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EnvironmentAuthPolicy from "./EnvironmentAuthPolicy.ts";

const layerEnvironmentAuthPolicy = (
  overrides?: Partial<ServerConfig.ServerConfig["Service"]>,
  policyLayer = EnvironmentAuthPolicy.layer,
) =>
  policyLayer.pipe(
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provide(
      Layer.effect(
        ServerConfig.ServerConfig,
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          return {
            ...config,
            ...overrides,
          } satisfies ServerConfig.ServerConfig["Service"];
        }),
      ).pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-policy-test-" })),
      ),
    ),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "EnvironmentAuthPolicy.layer",
  (it) => {
    it.effect("keeps desktop cookies port-scoped on the port a second instance lands on", () =>
      Effect.gen(function* () {
        const policy = yield* EnvironmentAuthPolicy.EnvironmentAuthPolicy;
        const descriptor = yield* policy.getDescriptor();

        expect(descriptor.sessionCookieName).toBe("t3_session_3774");
      }).pipe(
        Effect.provide(
          layerEnvironmentAuthPolicy({
            mode: "desktop",
            port: 3774,
          }),
        ),
      ),
    );

    it.effect("uses anonymous access for desktop mode when bound beyond loopback", () =>
      Effect.gen(function* () {
        const policy = yield* EnvironmentAuthPolicy.EnvironmentAuthPolicy;
        const descriptor = yield* policy.getDescriptor();

        expect(descriptor.policy).toBe("unsafe-no-auth");
        expect(descriptor.bootstrapMethods).toEqual([]);
        expect(descriptor.sessionMethods).toEqual(["anonymous"]);
      }).pipe(
        Effect.provide(
          layerEnvironmentAuthPolicy({
            mode: "desktop",
            host: "0.0.0.0",
          }),
        ),
      ),
    );

    it.effect("preserves the legacy loopback browser descriptor", () =>
      Effect.gen(function* () {
        const policy = yield* EnvironmentAuthPolicy.EnvironmentAuthPolicy;
        const descriptor = yield* policy.getDescriptor();

        expect(descriptor.policy).toBe("loopback-browser");
        expect(descriptor.bootstrapMethods).toEqual(["one-time-token"]);
        expect(descriptor.serverUpdateScope).toBe("environment:maintain");
        expect(descriptor.sessionCookieName).toMatch(/^t3_session_3773_[a-f0-9]{12}$/);
      }).pipe(
        Effect.provide(
          layerEnvironmentAuthPolicy(
            { mode: "web", host: "127.0.0.1", port: 3773 },
            EnvironmentAuthPolicy.layerLegacy,
          ),
        ),
      ),
    );
  },
);
