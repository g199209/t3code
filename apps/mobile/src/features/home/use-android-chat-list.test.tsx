import { RegistryContext } from "@effect/atom-react";
import { presentThreadShell, type EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { OlderSettled, OlderSettledPages } from "@t3tools/client-runtime/state/threads";
import {
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import type { Preferences } from "../../persistence/mobile-preferences";
import { mobilePreferencesAtom } from "../../state/preferences";
import { olderSettledThreads } from "../../state/threads";
import { makeRawThreadShell } from "../../test-fixtures";
import {
  androidEnvironmentGroupKey,
  androidProjectGroupKey,
  androidSettledGroupKey,
} from "./android-chat-groups";
import { useAndroidChatList } from "./use-android-chat-list";

const mock = vi.hoisted(() => ({ save: vi.fn(), mount: vi.fn() }));
vi.mock("../../state/preferences", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  return { mobilePreferencesAtom: Atom.make(AsyncResult.success({})), saveMobilePreferences: null };
});
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mock.save }));
vi.mock("../../state/threads", () => ({
  olderSettledThreads: { olderSettledAtom: vi.fn(), pagesAtom: vi.fn() },
}));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: undefined }));
vi.mock("../../state/olderSettledShelf", () => ({ useOlderSettledPageRows: mock.mount }));
vi.mock("gt-react-native", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react-native")>()),
  useGT: () => (text: string) => text,
}));

const local = EnvironmentId.make("wsl");
const remote = EnvironmentId.make("quantlab2");
const projectId = ProjectId.make("same-project");
const secondId = ProjectId.make("second-project");
const envs = new Set([local, remote]);
const projectKey = androidProjectGroupKey(local, projectId);
const remoteProjectKey = androidProjectGroupKey(remote, projectId);
const now = "2026-02-01T12:00:00.000Z";

function project(environmentId: EnvironmentId, id = projectId, title = "Repo"): EnvironmentProject {
  return {
    environmentId,
    id,
    title,
    workspaceRoot: "/repo",
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: now,
    updatedAt: now,
  };
}

function thread(
  env: EnvironmentId,
  id: string,
  day: number,
  fields: Partial<OrchestrationV2ThreadShell> = {},
) {
  return presentThreadShell(
    env,
    makeRawThreadShell({
      id: ThreadId.make(id),
      projectId,
      title: id,
      updatedAt: DateTime.makeUnsafe(`2026-01-${day.toString().padStart(2, "0")}T00:00:00Z`),
      ...fields,
    }),
  );
}

function setup() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mock.save.mockClear();
  mock.mount.mockClear();
  vi.mocked(olderSettledThreads.olderSettledAtom)
    .mockReset()
    .mockReturnValue(Atom.make<OlderSettled | null>(null));
  vi.mocked(olderSettledThreads.pagesAtom)
    .mockReset()
    .mockReturnValue(Atom.make<OlderSettledPages>({ reads: [], frontier: null, status: "ready" }));
  const registry = AtomRegistry.make();
  const writable = mobilePreferencesAtom as Atom.Writable<
    AsyncResult.AsyncResult<Preferences>,
    AsyncResult.AsyncResult<Preferences>
  >;
  mock.save.mockImplementation(
    ({ transform }: { transform: (value: Preferences) => Preferences }) => {
      const previous = AsyncResult.getOrElse(registry.get(writable), () => ({}) as Preferences);
      registry.set(writable, AsyncResult.success({ ...previous, ...transform(previous) }));
    },
  );
  const element = document.createElement("div");
  const root = createRoot(element);
  let state: ReturnType<typeof useAndroidChatList>;
  function App({ input }: { input: Parameters<typeof useAndroidChatList>[0] }) {
    state = useAndroidChatList(input);
    return null;
  }
  return {
    render: async (input: Parameters<typeof useAndroidChatList>[0]) => {
      await act(() =>
        root.render(
          <RegistryContext value={registry}>
            <App input={input} />
          </RegistryContext>,
        ),
      );
    },
    state: () => state,
    dispose: async () => {
      await act(() => root.unmount());
      registry.dispose();
      vi.unstubAllGlobals();
    },
  };
}

const options = {
  enabled: true,
  visible: true,
  now,
  projects: [project(local), project(remote), project(local, secondId, "Second repo")],
  pendingTasks: [],
  environmentId: null,
  projectRefs: null,
  environmentLabels: new Map([
    [local, "A WSL"],
    [remote, "B QuantLab"],
  ]),
  settlementEnvironmentIds: envs,
  snoozeEnvironmentIds: envs,
  pinReorderEnvironmentIds: envs,
  queuedThreadKeys: new Set<string>(),
  pendingOrder: null,
};

it("keeps matching pins above groups, displays Working first, and remembers disclosure per host and project", async () => {
  const app = setup();
  try {
    const date = DateTime.makeUnsafe("2026-01-05T00:00:00Z");
    const input = {
      ...options,
      threads: [
        thread(local, "pinned-local", 5, { pinnedAt: date, pinOrderKey: "b" }),
        thread(remote, "pinned-remote", 4, { pinnedAt: date, pinOrderKey: "a" }),
        thread(local, "awake", 13),
        thread(local, "snoozed", 15, { snoozedUntil: DateTime.makeUnsafe("2026-02-02T12:00:00Z") }),
        thread(local, "working", 3, {
          latestRunId: RunId.make("working"),
          activeRunId: RunId.make("working"),
          status: "running",
        }),
        thread(local, "settled", 20, { settledOverride: "settled", settledAt: date }),
        thread(remote, "remote", 18),
        thread(remote, "archived", 20, { archivedAt: date }),
      ],
    };
    await app.render(input);
    const keys = () =>
      app.state().items.map((item) => (item.type === "v2-thread" ? item.item.thread.id : item.key));
    expect(keys()).toEqual([
      "pinned-remote",
      "pinned-local",
      androidEnvironmentGroupKey(local),
      projectKey,
      "working",
      "snoozed",
      "awake",
      androidSettledGroupKey(projectKey),
      androidEnvironmentGroupKey(remote),
      remoteProjectKey,
      "remote",
    ]);
    const toggle = (key: string) =>
      act(() => {
        const item = app.state().items.find((item) => item.key === key);
        if (item?.type !== "android-chat-group") throw new Error(`Missing group ${key}`);
        app.state().toggle(item);
      });
    await toggle(androidSettledGroupKey(projectKey));
    const settled = app
      .state()
      .items.find((item) => item.type === "v2-thread" && item.item.thread.id === "settled");
    expect(settled).toMatchObject({ item: { variant: "slim" } });
    await toggle(projectKey);
    expect(keys()).not.toContain("working");
    expect(keys()).toContain("remote");
    await toggle(androidEnvironmentGroupKey(local));
    expect(keys()).not.toContain(projectKey);
    await toggle(androidEnvironmentGroupKey(local));
    expect(keys()).not.toContain("settled");
    await toggle(projectKey);
    expect(keys()).toContain("settled");
    await app.render({ ...input, environmentId: local });
    expect(keys()[0]).toBe("pinned-local");
    expect(keys()).not.toContain("pinned-remote");
    expect(keys()).not.toContain(remoteProjectKey);
    await app.render({ ...input, projectRefs: [{ environmentId: remote, projectId }] });
    expect(keys()[0]).toBe("pinned-remote");
    expect(keys()).not.toContain("pinned-local");
  } finally {
    await app.dispose();
  }
});

it("loads older Settled rows only for the expanded project", async () => {
  const app = setup();
  try {
    const before = "2026-01-12T00:00:00.000Z";
    const cut = Atom.make<OlderSettled | null>({
      before,
      beforeMs: Date.parse(before),
      counts: new Map([
        [projectId, 44],
        [secondId, 12],
      ]),
    });
    vi.mocked(olderSettledThreads.olderSettledAtom).mockImplementation((id) =>
      id === local ? cut : Atom.make(null),
    );
    const ready = Atom.make<OlderSettledPages>({
      reads: [],
      frontier: { settledAt: before },
      status: "ready",
    });
    const pending = Atom.make<OlderSettledPages>({
      reads: [],
      frontier: { settledAt: before },
      status: "pending",
    });
    vi.mocked(olderSettledThreads.pagesAtom).mockImplementation((_scope, pages) =>
      pages === 0 ? ready : pending,
    );
    await app.render({ ...options, threads: [] });
    const shelf = app.state().items.find((item) => item.key === androidSettledGroupKey(projectKey));
    expect(shelf).toMatchObject({ count: 44, expanded: false });
    expect(mock.mount).toHaveBeenLastCalledWith([]);
    if (shelf?.type !== "android-chat-group") throw new Error("Missing Settled group");
    await act(() => app.state().toggle(shelf));
    expect(mock.mount).toHaveBeenLastCalledWith([
      { key: projectKey, scope: { environmentId: local, projectIds: [projectId] }, pages: 1 },
    ]);
    expect(app.state().items).toContainEqual(
      expect.objectContaining({
        type: "android-chat-older",
        projectKey,
        hiddenCount: 44,
        state: "loading",
      }),
    );
  } finally {
    await app.dispose();
  }
});
