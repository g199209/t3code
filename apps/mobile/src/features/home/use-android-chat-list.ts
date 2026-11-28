import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { sortSettledThreads } from "@t3tools/client-runtime/state/thread-sort";
import {
  isListedSettledThread,
  settledShelfFrontier,
  unloadedOlderSettledCount,
  wantedOlderSettledPages,
  type OlderSettledScope,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";

import { keepMarked } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { useOlderSettledPageRows } from "../../state/olderSettledShelf";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { olderSettledThreads } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { computeThreadMoveAvailability, type PendingThreadOrder } from "../threads/threadOrder";
import {
  buildThreadListV2ListItems,
  getThreadListV2OrderedSection,
  THREAD_LIST_V2_SETTLED_INITIAL_COUNT,
  THREAD_LIST_V2_SETTLED_PAGE_COUNT,
  threadListV2LayoutTime,
} from "../threads/threadListV2";
import {
  androidChatGroupExpanded,
  androidChatThreadRow,
  androidSettledGroupKey,
  buildAndroidChatGroups,
  sortAndroidProjectThreads,
  toggleAndroidChatGroup,
  type AndroidChatGroupItem,
  type AndroidChatOlderItem,
  type AndroidChatProject,
  type ChatsListItem,
} from "./android-chat-groups";

const olderByEnvironmentAtom = Atom.family((key: string) =>
  Atom.make(
    (get) =>
      new Map(
        (JSON.parse(key) as EnvironmentId[]).map((id) => [
          id,
          get(olderSettledThreads.olderSettledAtom(id)),
        ]),
      ),
  ),
);

type PageRequest = {
  readonly key: string;
  readonly scope: OlderSettledScope;
  readonly pages: number;
};
const projectPagesAtom = Atom.family((key: string) =>
  Atom.make(
    (get) =>
      new Map(
        (JSON.parse(key) as PageRequest[]).map(({ key: projectKey, scope, pages }) => [
          projectKey,
          get(olderSettledThreads.pagesAtom(scope, pages)),
        ]),
      ),
  ),
);

const EMPTY_PREFERENCES: Readonly<Record<string, boolean>> = {};
const EMPTY_THREADS: readonly EnvironmentThreadShell[] = [];

type Input = Omit<
  Parameters<typeof buildAndroidChatGroups>[0],
  "olderProjectIds" | "unknownProjectLabel"
> & {
  readonly enabled: boolean;
  readonly visible: boolean;
  readonly pendingOrder: PendingThreadOrder | null;
  readonly pinReorderEnvironmentIds: ReadonlySet<EnvironmentId>;
};

function projectScope(project: AndroidChatProject): OlderSettledScope {
  return { environmentId: project.environmentId, projectIds: [project.projectId] };
}

export function useAndroidChatList(input: Input) {
  const gt = useGT();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const loaded = AsyncResult.isSuccess(preferences);
  const groupsPreference =
    (loaded ? preferences.value.androidChatGroups : undefined) ?? EMPTY_PREFERENCES;
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const [pageCounts, setPageCounts] = useState<Readonly<Record<string, number>>>({});
  const [limits, setLimits] = useState<Readonly<Record<string, number>>>({});
  const layoutTime = threadListV2LayoutTime({
    threads: input.enabled ? input.threads : EMPTY_THREADS,
    now: input.now,
    searchQuery: "",
  });
  const scopeEnvironments =
    input.enabled && input.visible
      ? [...input.settlementEnvironmentIds]
          .filter(
            (id) =>
              (input.environmentId === null || input.environmentId === id) &&
              (input.projectRefs === null ||
                input.projectRefs.some((ref) => ref.environmentId === id)),
          )
          .sort()
      : [];
  const older = useAtomValue(olderByEnvironmentAtom(JSON.stringify(scopeEnvironments)));
  const groups = input.enabled
    ? buildAndroidChatGroups({
        ...input,
        now: layoutTime,
        olderProjectIds: new Map(
          [...older].flatMap(([id, result]) => (result ? [[id, result.counts] as const] : [])),
        ),
        unknownProjectLabel: gt("Unknown project"),
      })
    : [];
  const expanded = (key: string, level: AndroidChatGroupItem["level"]) =>
    androidChatGroupExpanded(groupsPreference, key, level);
  const requests: PageRequest[] = [];
  if (input.visible) {
    for (const environment of groups) {
      if (!expanded(environment.key, "environment")) continue;
      for (const project of environment.projects) {
        if (
          !older.get(project.environmentId) ||
          !expanded(project.key, "project") ||
          !expanded(androidSettledGroupKey(project.key), "settled")
        )
          continue;
        requests.push({
          key: project.key,
          scope: projectScope(project),
          pages: pageCounts[project.key] ?? 0,
        });
      }
    }
  }
  requests.sort((left, right) => left.key.localeCompare(right.key));
  const pages = useAtomValue(projectPagesAtom(JSON.stringify(requests)));
  useOlderSettledPageRows(requests);

  const sortedPins = input.enabled
    ? getThreadListV2OrderedSection({
        ...input,
        section: "pinned",
        prioritizePins: true,
        now: layoutTime,
      })
    : EMPTY_THREADS;
  const moveAvailability = computeThreadMoveAvailability({
    allThreads: input.enabled ? input.threads : EMPTY_THREADS,
    section: "pinned",
    pendingOrder: input.pendingOrder,
    reorderableEnvironmentIds: input.pinReorderEnvironmentIds,
    ordered: sortedPins,
  });
  const renderThreads = (
    threads: readonly EnvironmentThreadShell[],
    pendingTasks: AndroidChatProject["pending"] = [],
  ) =>
    buildThreadListV2ListItems({
      items: threads.map((thread) => androidChatThreadRow(thread, { ...input, now: layoutTime })),
      pendingTasks,
      snoozeLabelNow: `${input.now.slice(0, 16)}:00.000Z`,
      snoozeEnvironmentIds: input.snoozeEnvironmentIds,
      queuedThreadKeys: input.queuedThreadKeys,
      moveAvailability,
      resolve: keepMarked,
    });

  const visiblePins = sortedPins.filter(
    (thread) =>
      (input.environmentId === null || thread.environmentId === input.environmentId) &&
      (input.projectRefs === null ||
        input.projectRefs.some(
          (project) =>
            project.environmentId === thread.environmentId &&
            project.projectId === thread.projectId,
        )),
  );
  const items: ChatsListItem[] = renderThreads(visiblePins);
  const growth: [string, number][] = [];
  function header(
    key: string,
    level: AndroidChatGroupItem["level"],
    label: string,
    count = 0,
  ): AndroidChatGroupItem {
    return {
      type: "android-chat-group",
      key,
      level,
      label,
      count,
      expanded: expanded(key, level),
      disabled: !loaded,
    };
  }
  for (const environment of groups) {
    const projectItems: ChatsListItem[] = [];
    for (const project of environment.projects) {
      const scope = projectScope(project);
      const olderForProject = older.get(project.environmentId) ?? null;
      const total =
        project.settled.length +
        unloadedOlderSettledCount({
          olderSettled: () => olderForProject,
          scopes: [scope],
          threads: project.allThreads,
        });
      if (project.visible.length === 0 && project.pending.length === 0 && total === 0) continue;
      projectItems.push(header(project.key, "project", project.label));
      if (!expanded(environment.key, "environment") || !expanded(project.key, "project")) continue;
      const visibleRows = sortAndroidProjectThreads(project);
      // Keep pending launches in their project behind the already-working chats.
      const firstInactive = project.visible.filter(({ working }) => working).length;
      projectItems.push(
        ...renderThreads(visibleRows.slice(0, firstInactive)),
        ...renderThreads(visibleRows.slice(firstInactive), project.pending),
      );
      const request = pages.get(project.key);
      const settledKey = androidSettledGroupKey(project.key);
      const open = expanded(settledKey, "settled");
      if (total === 0 && !request) continue;
      projectItems.push(header(settledKey, "settled", "", total));
      if (!open) continue;
      const limit = limits[project.key] ?? THREAD_LIST_V2_SETTLED_INITIAL_COUNT;
      const shelf = request === undefined ? [] : [{ older: olderForProject, pages: request }];
      const frontier = settledShelfFrontier(shelf);
      const listed = sortSettledThreads(
        project.settled.filter((thread) => isListedSettledThread(thread.source, frontier)),
      );
      const visible = listed.slice(0, limit);
      projectItems.push(...renderThreads(visible));
      if (request !== undefined) {
        const count = pageCounts[project.key] ?? 0;
        const wanted = wantedOlderSettledPages({
          requested: new Map([[project.environmentId, count]]),
          environments: new Map([
            [project.environmentId, { older: olderForProject, pages: request }],
          ]),
          listedCount: listed.length,
          visibleCount: limit,
        }).get(project.environmentId);
        if (wanted !== undefined && wanted > count) growth.push([project.key, wanted]);
      }
      const hiddenCount = Math.max(0, total - visible.length);
      const state =
        request?.status === "failed"
          ? "failed"
          : request?.status === "pending"
            ? "loading"
            : undefined;
      if (hiddenCount > 0 || state !== undefined) {
        projectItems.push({
          type: "android-chat-older",
          key: `${project.key}:older`,
          projectKey: project.key,
          hiddenCount,
          state,
        });
      }
    }
    if (projectItems.length === 0) continue;
    items.push(header(environment.key, "environment", environment.label));
    if (expanded(environment.key, "environment")) items.push(...projectItems);
  }

  const growthKey = JSON.stringify(growth);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetch the next page only for expanded projects below their visible limit
  useEffect(() => {
    const batch = JSON.parse(growthKey) as typeof growth;
    if (batch.length === 0) return;
    // oxlint-disable-next-line react/set-state-in-effect -- commit pagination demand from completed external page reads
    setPageCounts((previous) => {
      const next = { ...previous };
      for (const [key, count] of batch) next[key] = Math.max(previous[key] ?? 0, count);
      return next;
    });
  }, [growthKey]);

  const toggle = (item: AndroidChatGroupItem) => {
    void savePreferences({
      transform: (current) => ({
        androidChatGroups: toggleAndroidChatGroup(
          current.androidChatGroups ?? EMPTY_PREFERENCES,
          item.key,
          item.level,
        ),
      }),
    });
  };
  const showMore = (item: AndroidChatOlderItem) => {
    const request = requests.find(({ key }) => key === item.projectKey);
    if (item.state === "failed" && request)
      olderSettledThreads.retryPages(appAtomRegistry, request.scope, request.pages);
    else
      setLimits((previous) => ({
        ...previous,
        [item.projectKey]:
          (previous[item.projectKey] ?? THREAD_LIST_V2_SETTLED_INITIAL_COUNT) +
          THREAD_LIST_V2_SETTLED_PAGE_COUNT,
      }));
  };
  return { items, toggle, showMore };
}
