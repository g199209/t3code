import { presentThreadShell, type EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  buildThreadListItems,
  buildThreadListRowItems,
} from "@t3tools/client-runtime/state/thread-list";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { makeRawThreadShell } from "../../test-fixtures";
import { groupAndroidChatItems, type ChatsListItem } from "./android-chat-groups";
import { buildHomeProjectScopes } from "./homeThreadList";

const local = EnvironmentId.make("wsl");
const remote = EnvironmentId.make("quantlab2");
const projectId = ProjectId.make("repo");
const otherId = ProjectId.make("other");
const now = "2026-02-01T12:00:00Z";
const sharedRepo = {
  canonicalKey: "github.com/example/repo",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://github.com/example/repo.git",
  },
  displayName: "Repo",
} as const;

function project(environmentId: EnvironmentId, id = projectId, title = "Repo"): EnvironmentProject {
  return {
    environmentId,
    id,
    title,
    workspaceRoot: `/work/${id}`,
    repositoryIdentity: id === projectId ? sharedRepo : null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: now,
    updatedAt: now,
  };
}

function thread(
  environmentId: EnvironmentId,
  id: string,
  day: number,
  fields: Partial<OrchestrationV2ThreadShell> = {},
) {
  return presentThreadShell(
    environmentId,
    makeRawThreadShell({
      id: ThreadId.make(id),
      title: id,
      projectId,
      updatedAt: DateTime.makeUnsafe(`2026-01-${String(day).padStart(2, "0")}T00:00:00Z`),
      ...fields,
    }),
  );
}

const earlier = DateTime.makeUnsafe("2026-01-05T00:00:00Z");
const threads = [
  thread(local, "local-pin", 4, { pinnedAt: earlier, pinOrderKey: "b" }),
  thread(remote, "remote-pin", 3, { pinnedAt: earlier, pinOrderKey: "a" }),
  thread(local, "ordinary", 13),
  thread(local, "snoozed", 15, { snoozedUntil: DateTime.makeUnsafe("2026-02-02T12:00:00Z") }),
  thread(local, "working", 3, {
    latestRunId: RunId.make("run"),
    activeRunId: RunId.make("run"),
    status: "running",
  }),
  thread(remote, "remote-chat", 18),
  thread(local, "other-chat", 19, { projectId: otherId }),
  thread(local, "settled", 20, { settledOverride: "settled", settledAt: earlier }),
];
const projects = [project(local), project(remote), project(local, otherId, "Second project")];

function list(
  options: Partial<Parameters<typeof buildThreadListItems>[0]> = {},
  expansion: Readonly<Record<string, boolean>> = {},
) {
  const layout = buildThreadListItems({
    threads,
    now,
    environmentId: null,
    searchQuery: "",
    prioritizePins: true,
    settledShelfExpanded: false,
    snoozedShelfExpanded: true,
    ...options,
  });
  const items = buildThreadListRowItems({
    ...layout,
    pendingTasks: [],
    settledShelfExpanded: options.settledShelfExpanded ?? false,
  });
  return groupAndroidChatItems({
    items,
    expansion,
    preferencesLoaded: true,
    unknownProjectLabel: "Unknown project",
    projectScopes: buildHomeProjectScopes({
      projects,
      environmentId: options.environmentId ?? null,
      projectGroupingMode: "repository",
    }),
  });
}

const keys = (items: readonly ChatsListItem[]) =>
  items.map((item) =>
    item.type === "list-thread"
      ? item.item.thread.id
      : item.type === "android-chat-group"
        ? item.label
        : item.type,
  );

it("combines matching projects across hosts and puts the shared Settled shelf last", () => {
  expect(keys(list())).toEqual([
    "remote-pin",
    "local-pin",
    "Repo",
    "working",
    "remote-chat",
    "snoozed",
    "ordinary",
    "Second project",
    "other-chat",
    "list-settled-shelf",
  ]);
  const expanded = list({ settledShelfExpanded: true });
  expect(keys(expanded).slice(-2)).toEqual(["list-settled-shelf", "settled"]);
  expect(expanded.at(-1)).toMatchObject({ item: { variant: "slim" } });
  const repo = expanded.find((item) => item.type === "android-chat-group" && item.label === "Repo");
  expect(repo).toBeDefined();
  const collapsed = keys(list({ settledShelfExpanded: true }, { [repo!.key]: false }));
  expect(collapsed).not.toContain("working");
  expect(collapsed.slice(-2)).toEqual(["list-settled-shelf", "settled"]);
  const filtered = keys(list({ environmentId: local }, { [repo!.key]: false }));
  expect(filtered).toContain("Repo");
  expect(filtered).not.toContain("working");
});

it("applies existing Environment and Project filters to pins and the bottom shelf", () => {
  expect(keys(list({ environmentId: local }))).toContain("local-pin");
  expect(keys(list({ environmentId: local }))).not.toContain("remote-pin");
  const onlyRemote = list({
    projectRefs: [{ environmentId: remote, projectId }],
    settledShelfExpanded: true,
  });
  expect(keys(onlyRemote)).toEqual(["remote-pin", "Repo", "remote-chat"]);
});
