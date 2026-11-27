import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import {
  resolveThreadActivityTimestamp,
  toSortableTimestamp,
} from "@t3tools/client-runtime/state/thread-sort";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  isListedThreadLineage,
  type EnvironmentId,
  type ProjectId,
  type ScopedProjectRef,
} from "@t3tools/contracts";

import { scopedProjectKey, scopedThreadKey } from "../../lib/scopedEntities";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import type { ThreadListV2ListItem } from "../threads/threadListV2";
import { resolveThreadListV2WokeAt } from "../threads/threadListV2";

type GroupLevel = "environment" | "project" | "settled";

export interface AndroidChatGroupItem {
  readonly type: "android-chat-group";
  readonly key: string;
  readonly level: GroupLevel;
  readonly label: string;
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export interface AndroidChatOlderItem {
  readonly type: "android-chat-older";
  readonly key: string;
  readonly projectKey: string;
  readonly hiddenCount: number;
  readonly state: "loading" | "failed" | undefined;
}

export type AndroidChatListItem = AndroidChatGroupItem | AndroidChatOlderItem;
export type ChatsListItem = ThreadListV2ListItem | AndroidChatListItem;

export function androidChatListItemsAreEqual(previous: ChatsListItem, next: AndroidChatListItem) {
  return next.type === "android-chat-group"
    ? previous.type === next.type &&
        previous.key === next.key &&
        previous.level === next.level &&
        previous.label === next.label &&
        previous.count === next.count &&
        previous.expanded === next.expanded &&
        previous.disabled === next.disabled
    : previous.type === next.type &&
        previous.key === next.key &&
        previous.hiddenCount === next.hiddenCount &&
        previous.state === next.state;
}

export const androidEnvironmentGroupKey = (id: EnvironmentId) => `android:environment:${id}`;
export const androidProjectGroupKey = (environment: EnvironmentId, project: ProjectId) =>
  `android:project:${JSON.stringify([environment, project])}`;
export const androidSettledGroupKey = (projectKey: string) => `${projectKey}:settled`;

function defaultExpanded(level: GroupLevel) {
  return level !== "settled";
}

export function androidChatGroupExpanded(
  groups: Readonly<Record<string, boolean>>,
  key: string,
  level: GroupLevel,
) {
  return groups[key] ?? defaultExpanded(level);
}

export function toggleAndroidChatGroup(
  groups: Readonly<Record<string, boolean>>,
  key: string,
  level: GroupLevel,
) {
  const next = { ...groups };
  const expanded = !androidChatGroupExpanded(groups, key, level);
  if (expanded === defaultExpanded(level)) delete next[key];
  else next[key] = expanded;
  return next;
}

interface AndroidChatStateInput {
  readonly now: string;
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly queuedThreadKeys: ReadonlySet<string>;
}

export function androidChatThreadState(
  thread: EnvironmentThreadShell,
  input: AndroidChatStateInput,
) {
  const snoozed =
    input.snoozeEnvironmentIds.has(thread.environmentId) &&
    effectiveSnoozed(thread, { now: input.now });
  const settled =
    !snoozed &&
    input.settlementEnvironmentIds.has(thread.environmentId) &&
    thread.settledOverride === "settled" &&
    !input.queuedThreadKeys.has(scopedThreadKey(thread.environmentId, thread.id));
  return { snoozed, settled, working: !snoozed && !settled && isThreadWorking(thread) };
}

export function androidChatThreadRow(thread: EnvironmentThreadShell, input: AndroidChatStateInput) {
  const { snoozed, settled } = androidChatThreadState(thread, input);
  return {
    thread,
    variant: snoozed || settled ? ("slim" as const) : ("card" as const),
    snoozed,
    pinned: thread.pinnedAt != null,
    wokeAt: snoozed || settled ? null : resolveThreadListV2WokeAt(thread, input),
    isLast: false,
  };
}

export interface AndroidChatProject {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly label: string;
  readonly allThreads: EnvironmentThreadShell[];
  readonly visible: {
    readonly thread: EnvironmentThreadShell;
    readonly working: boolean;
    readonly activity: number;
  }[];
  readonly settled: EnvironmentThreadShell[];
  readonly pending: PendingNewTask[];
}

export function buildAndroidChatGroups(
  input: AndroidChatStateInput & {
    readonly projects: readonly EnvironmentProject[];
    readonly threads: readonly EnvironmentThreadShell[];
    readonly pendingTasks: readonly PendingNewTask[];
    readonly environmentId: EnvironmentId | null;
    readonly projectRefs: readonly ScopedProjectRef[] | null;
    readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
    readonly olderProjectIds: ReadonlyMap<EnvironmentId, ReadonlyMap<ProjectId, number>>;
    readonly unknownProjectLabel: string;
  },
) {
  const selected =
    input.projectRefs &&
    new Set(
      input.projectRefs.map((project) =>
        scopedProjectKey(project.environmentId, project.projectId),
      ),
    );
  const allowed = (environmentId: EnvironmentId, projectId: ProjectId) =>
    (input.environmentId === null || input.environmentId === environmentId) &&
    (selected === null || selected.has(scopedProjectKey(environmentId, projectId)));
  const names = new Map(
    input.projects.map((project) => [
      scopedProjectKey(project.environmentId, project.id),
      project.title,
    ]),
  );
  const groups = new Map<EnvironmentId, Map<string, AndroidChatProject>>();
  const projectOf = (environmentId: EnvironmentId, projectId: ProjectId): AndroidChatProject => {
    let projects = groups.get(environmentId);
    if (!projects) {
      projects = new Map();
      groups.set(environmentId, projects);
    }
    const key = androidProjectGroupKey(environmentId, projectId);
    let project = projects.get(key);
    if (!project) {
      project = {
        key,
        environmentId,
        projectId,
        label: names.get(scopedProjectKey(environmentId, projectId)) ?? input.unknownProjectLabel,
        allThreads: [],
        visible: [],
        settled: [],
        pending: [],
      };
      projects.set(key, project);
    }
    return project;
  };
  for (const thread of input.threads) {
    if (
      thread.archivedAt !== null ||
      !isListedThreadLineage(thread.lineage) ||
      !allowed(thread.environmentId, thread.projectId)
    )
      continue;
    const project = projectOf(thread.environmentId, thread.projectId);
    project.allThreads.push(thread);
    // Pins are rendered once, above every environment.
    if (thread.pinnedAt != null) continue;
    const state = androidChatThreadState(thread, input);
    if (state.settled) project.settled.push(thread);
    else
      project.visible.push({
        thread,
        working: state.working,
        activity:
          toSortableTimestamp(resolveThreadActivityTimestamp(thread) ?? thread.createdAt) ?? 0,
      });
  }
  for (const pending of input.pendingTasks) {
    if (allowed(pending.environmentId, pending.projectId))
      projectOf(pending.environmentId, pending.projectId).pending.push(pending);
  }
  for (const [environmentId, counts] of input.olderProjectIds) {
    for (const [projectId, count] of counts) {
      if (count > 0 && allowed(environmentId, projectId)) projectOf(environmentId, projectId);
    }
  }
  return [...groups]
    .map(([environmentId, projects]) => ({
      key: androidEnvironmentGroupKey(environmentId),
      label: input.environmentLabels.get(environmentId) ?? environmentId,
      projects: [...projects.values()].sort(compareGroup),
    }))
    .sort(compareGroup);
}

function compareGroup(
  left: { readonly label: string; readonly key: string },
  right: { readonly label: string; readonly key: string },
) {
  return left.label.localeCompare(right.label) || left.key.localeCompare(right.key);
}

export function sortAndroidProjectThreads(project: AndroidChatProject) {
  return [...project.visible]
    .sort(
      (left, right) =>
        Number(right.working) - Number(left.working) ||
        right.activity - left.activity ||
        left.thread.id.localeCompare(right.thread.id),
    )
    .map(({ thread }) => thread);
}
