import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  peerBridgeUrl,
  type PeerLinkCreateInput,
  type PeerLinkSummary,
} from "@t3tools/contracts/peerLink";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { render } from "../../../test/render";
import { LinkEnvironmentDialog, LinkedEnvironmentsSettings } from "./LinkedEnvironmentsSettings";

const hostId = EnvironmentId.make("mac");
const vmLink: PeerLinkSummary = {
  environmentId: EnvironmentId.make("vm"),
  label: "boat-task",
  urls: ["http://boat-task.example.ts.net:3773"],
  access: "full-access",
  linkedAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
  expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
};

// What the host's `peerLinks.list` answers. The CLI and agents link machines without this client.
const server = vi.hoisted(() => ({
  links: [] as Array<PeerLinkSummary>,
  started: 0,
  interrupted: 0,
  answer: Promise.resolve(),
  linkCalls: [] as Array<{ environmentId: EnvironmentId; input: PeerLinkCreateInput }>,
}));

function setup() {
  server.links = [];
  server.started = 0;
  server.interrupted = 0;
  server.answer = Promise.resolve();
  server.linkCalls = [];
}

vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => async (call: (typeof server.linkCalls)[number]) => {
    server.linkCalls.push(call);
    return { _tag: "Success", value: vmLink };
  }) as never,
}));

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => ({ label: "GMF-PC" })) as never,
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  usePreparedConnection: (() => Option.some({})) as never,
  useEnvironmentScope: () => true,
  useEnvironmentScopeDenied: () => false,
}));

vi.mock(import("~/state/peerPairingCode"), async (original) => ({
  ...(await original()),
  mintPairingCodeOn: async (id: EnvironmentId) => Result.succeed(`code-for-${id}`),
}));

vi.mock(import("~/state/peerLinks"), async (original) => {
  const actual = await original();
  const { Atom: AtomModule } = await import("effect/reactivity");
  const EffectModule = await import("effect/Effect");
  // The real list query's options: stale-while-revalidate, revalidating only when it is built.
  const list = AtomModule.make(
    EffectModule.gen(function* () {
      server.started += 1;
      yield* EffectModule.promise(() => server.answer);
      return { links: [...server.links] };
    }).pipe(
      EffectModule.onInterrupt(() =>
        EffectModule.sync(() => {
          server.interrupted += 1;
        }),
      ),
    ),
  ).pipe(AtomModule.swr({ staleTime: 10_000, revalidateOnMount: true }));
  const denied = AtomModule.make(false);
  return {
    ...actual,
    useLinkableMachines: () => [
      {
        environmentId: vmLink.environmentId,
        label: "WSL",
        machine: "linux" as const,
        connected: true,
        connectOnly: false,
        linked: false,
        saved: { enabled: true, connection: { phase: "connected" } as never },
        urls: vmLink.urls,
      },
    ],
    useLinkThroughRoutes: () => new Map(),
    useLinkBackOffers: (() => ({
      source: { environmentId: hostId, label: "GMF-PC", urls: [peerBridgeUrl(hostId)] },
      offerFor: () => ({ kind: "offered" }),
    })) as never,
    peerLinkEnvironment: {
      ...actual.peerLinkEnvironment,
      list: (() => list) as never,
      link: { ...actual.peerLinkEnvironment.link, permissionAtom: () => denied },
      unlink: { ...actual.peerLinkEnvironment.unlink, permissionAtom: () => denied },
    },
  };
});

/** Stands in for the chat composer, which reads the same list while a thread is open. */
function ComposerReader() {
  const result = useAtomValue(peerLinkEnvironment.list({ environmentId: hostId, input: {} }));
  return AsyncResult.isSuccess(result) ? <p>Composer loaded</p> : null;
}

describe("LinkedEnvironmentsSettings", () => {
  it("links the selected machine back to a local-only host using a separate one-time code per host", async () => {
    setup();
    await using screen = await render(
      <LinkEnvironmentDialog
        open
        environmentId={hostId}
        onOpenChange={() => {}}
        prefill={{ choice: vmLink.environmentId }}
      />,
    );
    await expect.element(screen.getByText("Pairing code", { exact: true })).not.toBeInTheDocument();
    await screen.getByRole("checkbox", { name: /Also link WSL back to GMF-PC/ }).click();
    await screen.getByRole("button", { name: "Link", exact: true }).click();
    await expect
      .poll(() => server.linkCalls)
      .toEqual([
        {
          environmentId: hostId,
          input: {
            url: vmLink.urls[0],
            expectedEnvironmentId: vmLink.environmentId,
            expectedLabel: "WSL",
            pairingCode: "code-for-vm",
            access: "approval-required",
          },
        },
        {
          environmentId: vmLink.environmentId,
          input: {
            url: peerBridgeUrl(hostId),
            expectedEnvironmentId: hostId,
            expectedLabel: "GMF-PC",
            pairingCode: "code-for-mac",
            access: "approval-required",
          },
        },
      ]);
  });

  it("shows a link made elsewhere while the composer keeps the list loaded", async () => {
    setup();
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await using composer = await render(
      <RegistryContext.Provider value={registry}>
        <ComposerReader />
      </RegistryContext.Provider>,
    );
    await expect.element(composer.getByText("Composer loaded")).toBeVisible();

    server.links = [vmLink];
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <LinkedEnvironmentsSettings
          environmentId={hostId}
          environmentLabel={null}
          isSearchTarget={false}
        />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByRole("heading", { name: "boat-task" })).toBeVisible();
  });

  it("leaves a list that is still loading to answer", async () => {
    setup();
    // useLiveRefresh remembers each view's last read across mounts, so this view gets its own host.
    const loadingHostId = EnvironmentId.make("mac-loading");
    let answer = () => {};
    server.answer = new Promise((resolve) => {
      answer = resolve;
    });
    server.links = [vmLink];
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <LinkedEnvironmentsSettings
          environmentId={loadingHostId}
          environmentLabel={null}
          isSearchTarget={false}
        />
      </RegistryContext.Provider>,
    );
    await expect.element(screen.getByRole("status")).toBeVisible();

    answer();
    await expect.element(screen.getByRole("heading", { name: "boat-task" })).toBeVisible();
    expect(server).toMatchObject({ started: 1, interrupted: 0 });
  });
});
