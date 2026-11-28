import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  resolveThreadActivityTimestamp,
  sortSettledThreads,
  toSortableTimestamp,
} from "@t3tools/client-runtime/state/thread-sort";
import {
  isListedSettledThread,
  settledShelfFrontier,
  unloadedOlderSettledCount,
  wantedOlderSettledPages,
  type OlderSettled,
  type OlderSettledScope,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { useEffect, useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useOlderSettledPageRows } from "../../state/olderSettledShelf";
import { olderSettledThreads } from "../../state/threads";
import type { SidebarSection } from "../Sidebar.logic";

export const SIDEBAR_SETTLED_PAGE_SIZE = 25;
const INITIAL_SETTLED_LIMIT = 10;
const Expansion = Schema.Record(Schema.String, Schema.Boolean);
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

type ThreadRow = { readonly thread: EnvironmentThreadShell; readonly section: SidebarSection };
type ProjectBucket = {
  readonly key: string;
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly group: SidebarProjectSnapshot | undefined;
  readonly rows: ThreadRow[];
  readonly allThreads: EnvironmentThreadShell[];
};

function compareGroup(
  left: { readonly label: string; readonly key: string },
  right: { readonly label: string; readonly key: string },
) {
  return left.label.localeCompare(right.label) || left.key.localeCompare(right.key);
}

function sortProjectChatRows(rows: readonly ThreadRow[]) {
  return rows
    .map((row) => ({
      ...row,
      time:
        toSortableTimestamp(resolveThreadActivityTimestamp(row.thread) ?? row.thread.createdAt) ??
        0,
    }))
    .sort(
      (left, right) =>
        Number(right.section === "working") - Number(left.section === "working") ||
        right.time - left.time ||
        left.thread.id.localeCompare(right.thread.id),
    );
}

function buildSidebarChatGroups(input: {
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly projects: readonly SidebarProjectSnapshot[];
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly environmentId: EnvironmentId | null;
  readonly rows: readonly ThreadRow[];
  readonly older: ReadonlyMap<EnvironmentId, OlderSettled | null>;
  readonly unknownProjectLabel: string;
}) {
  const metadata = new Map(
    input.projects.map((project) => [`${project.environmentId}:${project.id}`, project]),
  );
  const byHost = new Map<EnvironmentId, Map<string, ProjectBucket>>();
  const allowed = (env: EnvironmentId, id: ProjectId) =>
    (input.environmentId === null || input.environmentId === env) &&
    (input.scopedProjectKeys === null || input.scopedProjectKeys.has(`${env}:${id}`));
  const projectOf = (env: EnvironmentId, id: ProjectId) => {
    let projects = byHost.get(env);
    if (!projects) {
      projects = new Map();
      byHost.set(env, projects);
    }
    const key = JSON.stringify([env, id]);
    let project = projects.get(key);
    if (!project) {
      const group = metadata.get(`${env}:${id}`);
      project = {
        key,
        id,
        environmentId: env,
        group,
        label: group?.displayName ?? input.unknownProjectLabel,
        rows: [],
        allThreads: [],
      };
      projects.set(key, project);
    }
    return project;
  };
  for (const row of input.rows) {
    const { thread, section } = row;
    if (!allowed(thread.environmentId, thread.projectId)) continue;
    const project = projectOf(thread.environmentId, thread.projectId);
    project.allThreads.push(thread);
    if (section !== "pinned") project.rows.push(row);
  }
  for (const [env, older] of input.older) {
    for (const [id, count] of older?.counts ?? []) {
      if (count > 0 && allowed(env, id)) projectOf(env, id);
    }
  }
  return [...byHost]
    .map(([environmentId, projects]) => ({
      key: `env:${environmentId}`,
      label: input.environmentLabels.get(environmentId) ?? environmentId,
      projects: [...projects.values()].sort(compareGroup),
    }))
    .sort(compareGroup);
}

export function useGroupedSidebar(
  input: Omit<Parameters<typeof buildSidebarChatGroups>[0], "older"> & {
    readonly enabled: boolean;
    readonly environmentIds: ReadonlyArray<EnvironmentId>;
  },
) {
  const { enabled, environmentIds } = input;
  const [expansion, setExpansion] = useLocalStorage("t3code:sidebar:chat-groups", {}, Expansion);
  const [counts, setCounts] = useState<Readonly<Record<string, number>>>({});
  const [limits, setLimits] = useState<Readonly<Record<string, number>>>({});
  const older = useAtomValue(
    olderByEnvironmentAtom(JSON.stringify(enabled ? environmentIds.toSorted() : [])),
  );
  const groups = buildSidebarChatGroups({ ...input, older });
  const expanded = (key: string, initial = true) => expansion[key] ?? initial;
  const scopeOf = (project: ProjectBucket): OlderSettledScope => ({
    environmentId: project.environmentId,
    projectIds: [project.id],
  });
  const requests = enabled
    ? groups
        .flatMap((environment) =>
          expanded(environment.key)
            ? environment.projects.flatMap((project): PageRequest[] =>
                expanded(project.key) &&
                expanded(`${project.key}:settled`, false) &&
                older.get(project.environmentId)
                  ? [{ key: project.key, scope: scopeOf(project), pages: counts[project.key] ?? 0 }]
                  : [],
              )
            : [],
        )
        .sort((a, b) => a.key.localeCompare(b.key))
    : [];
  const pageStates = useAtomValue(projectPagesAtom(JSON.stringify(requests)));
  useOlderSettledPageRows(requests);
  const growth: [string, number][] = [];
  const environments = groups.flatMap((environment) => {
    const projects = environment.projects.flatMap((project) => {
      const scope = scopeOf(project);
      const recent = sortProjectChatRows(
        project.rows.filter(({ section }) => section !== "settled"),
      );
      const settled = sortSettledThreads(
        project.rows.filter(({ section }) => section === "settled").map(({ thread }) => thread),
      );
      const olderHere = older.get(project.environmentId) ?? null;
      const settledCount =
        settled.length +
        unloadedOlderSettledCount({
          olderSettled: () => olderHere,
          scopes: [scope],
          threads: project.allThreads,
        });
      if (!recent.length && !settledCount) return [];
      const open = expanded(environment.key) && expanded(project.key);
      const settledExpanded = expanded(`${project.key}:settled`, false);
      const pages = pageStates.get(project.key);
      const limit = limits[project.key] ?? INITIAL_SETTLED_LIMIT;
      const shelf = pages === undefined ? [] : [{ older: olderHere, pages }];
      const frontier = settledShelfFrontier(shelf);
      const listed =
        open && settledExpanded
          ? settled.filter((thread) => isListedSettledThread(thread.source, frontier))
          : [];
      if (pages !== undefined) {
        const current = counts[project.key] ?? 0;
        const wanted = wantedOlderSettledPages({
          requested: new Map([[project.environmentId, current]]),
          environments: new Map([[project.environmentId, { older: olderHere, pages }]]),
          listedCount: listed.length,
          visibleCount: limit,
        }).get(project.environmentId);
        if (wanted !== undefined && wanted > current) growth.push([project.key, wanted]);
      }
      const shownSettled = listed.slice(0, limit);
      return [
        {
          ...project,
          expanded: expanded(project.key),
          recent: open ? recent : [],
          settled: shownSettled,
          hiddenThreads: open ? [] : project.rows.map(({ thread }) => thread),
          settledCount,
          settledExpanded,
          hiddenSettledCount: Math.max(0, settledCount - shownSettled.length),
          loading: pages?.status === "pending",
          failed: pages?.status === "failed",
        },
      ];
    });
    return projects.length === 0
      ? []
      : [{ ...environment, expanded: expanded(environment.key), projects }];
  });
  const growthKey = JSON.stringify(growth);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- page requests follow the frontier returned by the server
  useEffect(() => {
    const batch = JSON.parse(growthKey) as typeof growth;
    if (!batch.length) return;
    // oxlint-disable-next-line react/set-state-in-effect -- commit demand based on external page reads
    setCounts((previous) => {
      const next = { ...previous };
      for (const [key, count] of batch) next[key] = Math.max(previous[key] ?? 0, count);
      return next;
    });
  }, [growthKey]);
  const toggle = (key: string, initial = true) =>
    setExpansion((previous) => {
      const next = { ...previous };
      const value = !(previous[key] ?? initial);
      if (value === initial) delete next[key];
      else next[key] = value;
      return next;
    });
  const showMore = (key: string) => {
    const request = requests.find((item) => item.key === key);
    const status = pageStates.get(key)?.status;
    if (status === "pending") return;
    if (status === "failed" && request)
      olderSettledThreads.retryPages(appAtomRegistry, request.scope, request.pages);
    else
      setLimits((previous) => ({
        ...previous,
        [key]: (previous[key] ?? INITIAL_SETTLED_LIMIT) + SIDEBAR_SETTLED_PAGE_SIZE,
      }));
  };
  return { environments, toggle, showMore };
}
