import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import {
  resolveThreadActivityTimestamp,
  toSortableTimestamp,
} from "@t3tools/client-runtime/state/thread-sort";

import { scopedProjectKey } from "../../lib/scopedEntities";
import type { ThreadListV2ListItem } from "../threads/threadListV2";
import type { HomeProjectScope } from "./homeThreadList";

export interface AndroidChatGroupItem {
  readonly type: "android-chat-group";
  readonly key: string;
  readonly label: string;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export type ChatsListItem = ThreadListV2ListItem | AndroidChatGroupItem;

export function androidChatListItemsAreEqual(previous: ChatsListItem, next: AndroidChatGroupItem) {
  return (
    previous.type === next.type &&
    previous.key === next.key &&
    previous.label === next.label &&
    previous.expanded === next.expanded &&
    previous.disabled === next.disabled
  );
}

type ProjectRow = {
  readonly item: ThreadListV2ListItem;
  readonly rank: number;
  readonly time: number;
};

export function groupAndroidChatItems(input: {
  readonly items: readonly ThreadListV2ListItem[];
  readonly projectScopes: readonly HomeProjectScope[];
  readonly expansion: Readonly<Record<string, boolean>>;
  readonly preferencesLoaded: boolean;
  readonly unknownProjectLabel: string;
}): readonly ChatsListItem[] {
  const scopeByProject = new Map(
    input.projectScopes.flatMap((scope) =>
      scope.projectRefs.map(
        (ref) => [scopedProjectKey(ref.environmentId, ref.projectId), scope] as const,
      ),
    ),
  );
  const projects = new Map<
    string,
    { readonly key: string; readonly label: string; readonly rows: ProjectRow[] }
  >();
  const pinned: ChatsListItem[] = [];
  const settledIndex = input.items.findIndex((item) => item.type === "v2-settled-shelf");
  const activeEnd = settledIndex === -1 ? input.items.length : settledIndex;
  for (const item of input.items.slice(0, activeEnd)) {
    if (item.type !== "v2-thread" && item.type !== "v2-pending") continue;
    if (item.type === "v2-thread" && item.item.pinned) {
      pinned.push(item);
      continue;
    }
    const row = item.type === "v2-thread" ? item.item.thread : item.pendingTask;
    const physicalKey = scopedProjectKey(row.environmentId, row.projectId);
    const scope = scopeByProject.get(physicalKey);
    const key = scope
      ? `android:logical-project:${scope.key}`
      : `android:project:${JSON.stringify([row.environmentId, row.projectId])}`;
    let project = projects.get(key);
    if (!project) {
      project = { key, label: scope?.title ?? input.unknownProjectLabel, rows: [] };
      projects.set(key, project);
    }
    const rank =
      item.type === "v2-pending"
        ? 1
        : !item.item.snoozed && isThreadWorking(item.item.thread)
          ? 0
          : 2;
    const activity =
      item.type === "v2-thread" ? resolveThreadActivityTimestamp(item.item.thread) : null;
    project.rows.push({ item, rank, time: toSortableTimestamp(activity ?? row.createdAt) ?? 0 });
  }
  const items = [...pinned];
  const order = [...projects.values()].sort(
    (left, right) => left.label.localeCompare(right.label) || left.key.localeCompare(right.key),
  );
  for (const project of order) {
    const expanded = input.expansion[project.key] !== false;
    items.push({
      type: "android-chat-group",
      key: project.key,
      label: project.label,
      expanded,
      disabled: !input.preferencesLoaded,
    });
    if (!expanded) continue;
    project.rows.sort(
      (left, right) =>
        left.rank - right.rank ||
        right.time - left.time ||
        left.item.key.localeCompare(right.item.key),
    );
    items.push(...project.rows.map(({ item }) => item));
  }
  items.push(...input.items.slice(activeEnd));
  return items;
}
