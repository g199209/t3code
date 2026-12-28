import { T, msg, useGT, useMessages } from "gt-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  threadChangedRepositories,
  threadGitRepositories,
} from "@t3tools/client-runtime/state/thread-repositories";
import type {
  ReviewCommitLogEntry,
  ReviewCommitLogRef,
  ReviewCommitLogScope,
} from "@t3tools/contracts/review";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  GitBranchIcon,
  GitGraphIcon,
  SearchIcon,
  TagIcon,
  XIcon,
} from "lucide-react";
import {
  memo,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  useEffect,
  useState,
} from "react";

import { RefreshIcon } from "~/components/ui/refresh-icon";
import { cn } from "~/lib/utils";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { textDirection } from "~/textDirection";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import {
  selectThreadDiffPanelSelection,
  selectThreadGitRepositoryPath,
  useDiffPanelStore,
} from "../diffPanelStore";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import { useRightPanelStore } from "../rightPanelStore";
import { useProject, useQuietThreadProjection, useThreadWorkspace } from "../state/entities";
import { filesystemEnvironment } from "../state/filesystem";
import { useEnvironmentQuery } from "../state/query";
import { reviewEnvironment } from "../state/review";
import { useAtomCommand } from "../state/use-atom-command";
import { vcsEnvironment } from "../state/vcs";
import { DiffPanelShell } from "./DiffPanelShell";
import {
  computeGitGraphLayout,
  gitGraphColor,
  gitGraphCurvePath,
  type GitGraphRowLayout,
} from "./gitGraphLayout";
import { Button } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "./ui/menu";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { Skeleton } from "./ui/skeleton";
import { Toggle, ToggleGroup } from "./ui/toggle-group";

const PAGE_SIZE = 100;
const ROW_HEIGHT = 28;
const GRAPH_PADDING_X = 10;
const MAX_INLINE_REFS = 4;
const THREAD_FOLDER = "__thread_folder__";
const NO_GIT_REPOSITORIES: ReturnType<typeof threadChangedRepositories> = Object.freeze([]);

interface GitGraphPanelProps {
  readonly threadRef: ScopedThreadRef | null;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly visible: boolean;
  readonly workspaceMutationId: string | null;
}

interface PaginationState {
  readonly baseKey: string;
  readonly extraCommits: ReadonlyArray<ReviewCommitLogEntry>;
  readonly hasMore: boolean;
  readonly nextSkip: number | null;
  readonly error: string | null;
}

function mergeUniqueCommits(
  firstPage: ReadonlyArray<ReviewCommitLogEntry>,
  extraPages: ReadonlyArray<ReviewCommitLogEntry>,
): ReadonlyArray<ReviewCommitLogEntry> {
  if (extraPages.length === 0) return firstPage;
  const seen = new Set(firstPage.map((commit) => commit.sha));
  const merged = [...firstPage];
  for (const commit of extraPages) {
    if (!seen.has(commit.sha)) {
      seen.add(commit.sha);
      merged.push(commit);
    }
  }
  return merged;
}

function refBadgeStyle(ref: ReviewCommitLogRef, laneColor: string): CSSProperties | undefined {
  if (ref.kind === "head") {
    return {
      borderColor: `color-mix(in srgb, ${laneColor} 65%, transparent)`,
      backgroundColor: `color-mix(in srgb, ${laneColor} 18%, transparent)`,
    };
  }
  if (ref.kind === "local") {
    return {
      borderColor: `color-mix(in srgb, ${laneColor} 42%, transparent)`,
      backgroundColor: `color-mix(in srgb, ${laneColor} 10%, transparent)`,
    };
  }
  return undefined;
}

function RefPill({ refItem, laneColor }: { refItem: ReviewCommitLogRef; laneColor: string }) {
  const isHead = refItem.kind === "head";
  const isTag = refItem.kind === "tag";
  const isRemote = refItem.kind === "remote";
  return (
    <SharedTooltipTrigger
      render={
        <span
          className={cn(
            "inline-flex max-w-36 shrink-0 items-center gap-1 rounded border px-1.5 py-px text-3xs leading-tight",
            isHead
              ? "font-semibold text-foreground"
              : isTag
                ? "border-warning/45 bg-warning-surface font-medium text-warning-foreground"
                : isRemote
                  ? "border-dashed border-border/90 bg-muted/50 text-muted-foreground"
                  : "font-medium text-foreground/90",
          )}
          style={refBadgeStyle(refItem, laneColor)}
        />
      }
      label={refItem.name}
    >
      {isTag ? (
        <TagIcon className="size-2.5 shrink-0 opacity-80" />
      ) : (
        <GitBranchIcon
          className="size-2.5 shrink-0 opacity-85"
          style={isHead || refItem.kind === "local" ? { color: laneColor } : undefined}
        />
      )}
      <span className="truncate" dir="ltr">
        {refItem.name}
      </span>
    </SharedTooltipTrigger>
  );
}

const CommitGraphCell = memo(function CommitGraphCell({
  row,
  isHead,
  laneWidth,
  width,
}: {
  readonly row: GitGraphRowLayout;
  readonly isHead: boolean;
  readonly laneWidth: number;
  readonly width: number;
}) {
  const midY = ROW_HEIGHT / 2;
  const xOf = (lane: number) => GRAPH_PADDING_X + lane * laneWidth;
  const commitX = xOf(row.commitLane);
  const commitColor = gitGraphColor(row.colorIndex);

  const straightTop = row.topSegments.filter((seg) => seg.fromLane === seg.toLane);
  const curvedTop = row.topSegments.filter((seg) => seg.fromLane !== seg.toLane);
  const straightBottom = row.bottomSegments.filter((seg) => seg.fromLane === seg.toLane);
  const curvedBottom = row.bottomSegments.filter((seg) => seg.fromLane !== seg.toLane);

  return (
    <svg
      width={width}
      height={ROW_HEIGHT}
      viewBox={`0 0 ${width} ${ROW_HEIGHT}`}
      className="block shrink-0 overflow-visible"
      aria-hidden="true"
    >
      {straightTop.map((seg) => (
        <path
          key={`st-${seg.fromLane}-${seg.toLane}-${seg.colorIndex}`}
          d={gitGraphCurvePath(xOf(seg.fromLane), 0, xOf(seg.toLane), midY)}
          stroke={gitGraphColor(seg.colorIndex)}
          strokeWidth={2}
          fill="none"
        />
      ))}
      {straightBottom.map((seg) => (
        <path
          key={`sb-${seg.fromLane}-${seg.toLane}-${seg.colorIndex}`}
          d={gitGraphCurvePath(xOf(seg.fromLane), midY, xOf(seg.toLane), ROW_HEIGHT)}
          stroke={gitGraphColor(seg.colorIndex)}
          strokeWidth={2}
          fill="none"
        />
      ))}
      {curvedTop.map((seg) => (
        <path
          key={`ct-${seg.fromLane}-${seg.toLane}-${seg.colorIndex}`}
          d={gitGraphCurvePath(xOf(seg.fromLane), 0, xOf(seg.toLane), midY)}
          stroke={gitGraphColor(seg.colorIndex)}
          strokeWidth={2}
          strokeLinecap="round"
          fill="none"
        />
      ))}
      {curvedBottom.map((seg) => (
        <path
          key={`cb-${seg.fromLane}-${seg.toLane}-${seg.colorIndex}`}
          d={gitGraphCurvePath(xOf(seg.fromLane), midY, xOf(seg.toLane), ROW_HEIGHT)}
          stroke={gitGraphColor(seg.colorIndex)}
          strokeWidth={2}
          strokeLinecap="round"
          fill="none"
        />
      ))}
      {isHead ? (
        <circle
          cx={commitX}
          cy={midY}
          r={6}
          fill="none"
          stroke={commitColor}
          strokeWidth={1.5}
          opacity={0.85}
        />
      ) : null}
      {row.isMerge ? (
        <circle
          cx={commitX}
          cy={midY}
          r={4}
          fill="var(--background)"
          stroke={commitColor}
          strokeWidth={2}
        />
      ) : (
        <circle
          cx={commitX}
          cy={midY}
          r={3.5}
          fill={commitColor}
          stroke="var(--background)"
          strokeWidth={1.25}
        />
      )}
    </svg>
  );
});

const SKELETON_ROWS = [
  { id: "s0", size: "medium" },
  { id: "s1", size: "short" },
  { id: "s2", size: "long" },
  { id: "s3", size: "medium" },
  { id: "s4", size: "short" },
  { id: "s5", size: "long" },
  { id: "s6", size: "medium" },
  { id: "s7", size: "short" },
  { id: "s8", size: "long" },
  { id: "s9", size: "medium" },
] as const;

function GitGraphLoadingSkeleton() {
  return (
    <div className="space-y-1.5 px-3 py-2" role="status" aria-live="polite">
      {SKELETON_ROWS.map((row) => (
        <div key={row.id} className="flex h-6 items-center gap-3">
          <Skeleton shape="pill" className="size-2.5 shrink-0" />
          <Skeleton
            shape="pill"
            className={
              row.size === "short"
                ? "h-2.5 w-1/2"
                : row.size === "medium"
                  ? "h-2.5 w-3/5"
                  : "h-2.5 w-2/3"
            }
          />
          <Skeleton shape="pill" className="ml-auto h-2.5 w-14 shrink-0" />
        </div>
      ))}
    </div>
  );
}

export default function GitGraphPanel({
  threadRef,
  composerDraftTarget,
  visible,
  workspaceMutationId,
}: GitGraphPanelProps) {
  const gt = useGT();
  const messages = useMessages();
  const [scope, setScope] = useState<ReviewCommitLogScope>("all");
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [pagination, setPagination] = useState<PaginationState | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [copiedSha, setCopiedSha] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces commit search text before running a git log RPC
  useEffect(() => {
    const trimmed = searchInput.trim();
    if (trimmed === debouncedSearch) return;
    const timer = window.setTimeout(() => {
      setDebouncedSearch(trimmed);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [searchInput, debouncedSearch]);

  const serverThreadWorkspace = useThreadWorkspace(threadRef);
  // A new thread has no server thread yet; its draft names the checkout to inspect.
  const draftThread = useComposerDraftStore((store) =>
    threadRef === null && typeof composerDraftTarget === "string"
      ? store.getDraftSession(composerDraftTarget)
      : null,
  );
  const activeThread =
    threadRef !== null && serverThreadWorkspace !== null
      ? {
          environmentId: threadRef.environmentId,
          projectId: serverThreadWorkspace.projectId,
          worktreePath: serverThreadWorkspace.worktreePath,
        }
      : draftThread;
  const panelThreadRef =
    threadRef ??
    (draftThread ? scopeThreadRef(draftThread.environmentId, draftThread.threadId) : null);
  const activeProject = useProject(
    activeThread
      ? {
          environmentId: activeThread.environmentId,
          projectId: activeThread.projectId,
        }
      : null,
  );
  const activeCwd = activeThread?.worktreePath ?? activeProject?.workspaceRoot ?? null;
  const fileAccess = useFilesystemReadAccess(activeThread?.environmentId ?? null, messages);
  const canReadFiles = fileAccess.canReadFiles;

  const threadFolderStatusQuery = useEnvironmentQuery(
    visible && activeThread != null && activeCwd !== null
      ? vcsEnvironment.status({
          environmentId: activeThread.environmentId,
          input: { cwd: activeCwd },
        })
      : null,
  );
  const threadFolderIsRepo = threadFolderStatusQuery.data?.isRepo ?? true;
  const repositoryStructure = useQuietThreadProjection(visible ? threadRef : null);
  const tracksFolders = (activeProject?.trackedFolders?.length ?? 0) > 0;
  const threadWorktreePath = activeThread?.worktreePath ?? null;

  const taskFolderQuery = useEnvironmentQuery(
    visible && tracksFolders && activeThread != null && threadWorktreePath !== null
      ? filesystemEnvironment.taskFolder({
          environmentId: activeThread.environmentId,
          input: { worktreePath: threadWorktreePath },
        })
      : null,
  );
  const projectFoldersQuery = useEnvironmentQuery(
    visible && tracksFolders && activeThread != null && threadWorktreePath === null
      ? filesystemEnvironment.listFolders({
          environmentId: activeThread.environmentId,
          input: { projectId: activeThread.projectId },
        })
      : null,
  );

  const gitRepositories = threadGitRepositories({
    changed:
      repositoryStructure === null
        ? NO_GIT_REPOSITORIES
        : threadChangedRepositories(repositoryStructure.projection),
    taskFolder: taskFolderQuery.data?.taskFolder ?? null,
    folders: projectFoldersQuery.data?.folders ?? null,
    threadCwd: activeCwd,
  });

  const gitRepositoryPath = useDiffPanelStore((state) =>
    selectThreadGitRepositoryPath(state, panelThreadRef),
  );
  const savedGitRepository = gitRepositories.find(
    (repository) => repository.repositoryPath === gitRepositoryPath,
  );
  const gitRepositoryResolving =
    gitRepositoryPath !== null &&
    savedGitRepository === undefined &&
    (taskFolderQuery.isPending || projectFoldersQuery.isPending);
  const gitRepository =
    savedGitRepository ?? (threadFolderIsRepo ? null : (gitRepositories[0] ?? null));
  const gitCwd = gitRepositoryResolving ? null : (gitRepository?.cwd ?? activeCwd);
  const isGitRepo = threadFolderIsRepo || gitRepository !== null;

  const selectedDiffSelection = useDiffPanelStore((state) =>
    selectThreadDiffPanelSelection(state, panelThreadRef),
  );
  const selectedCommitSha =
    selectedDiffSelection.kind === "commit" ? selectedDiffSelection.sha : null;

  const gitCwdStatusQuery = useEnvironmentQuery(
    visible && isGitRepo && activeThread != null && gitCwd !== null
      ? vcsEnvironment.status({
          environmentId: activeThread.environmentId,
          input: { cwd: gitCwd },
        })
      : null,
  );
  const statusDetail = gitCwdStatusQuery.data
    ? JSON.stringify([gitCwdStatusQuery.data.refName, gitCwdStatusQuery.data.headSha])
    : undefined;

  const commitLogAtom =
    visible && canReadFiles && isGitRepo && activeThread != null && gitCwd !== null
      ? revisionedQuery(
          reviewEnvironment.commitLog({
            environmentId: activeThread.environmentId,
            input: {
              cwd: gitCwd,
              scope,
              limit: PAGE_SIZE,
              ...(debouncedSearch.length > 0 ? { search: debouncedSearch } : {}),
            },
          }),
          workspaceMutationId,
          statusDetail === undefined ? {} : { detail: statusDetail },
        )
      : null;

  const commitLogQuery = useEnvironmentQuery(commitLogAtom, messages);
  const loadCommitLogPage = useAtomCommand(reviewEnvironment.loadCommitLogPage, {
    reportFailure: false,
  });

  const firstPage = commitLogQuery.data;
  const baseKey = JSON.stringify([
    activeThread?.environmentId ?? null,
    gitCwd ?? null,
    scope,
    debouncedSearch,
    firstPage?.headSha ?? null,
    firstPage?.commits[0]?.sha ?? null,
  ]);
  const activePagination = pagination?.baseKey === baseKey ? pagination : null;
  const commits = mergeUniqueCommits(
    firstPage?.commits ?? [],
    activePagination?.extraCommits ?? [],
  );
  const hasMore = activePagination ? activePagination.hasMore : (firstPage?.hasMore ?? false);
  const nextSkip = activePagination
    ? activePagination.nextSkip
    : (firstPage?.nextSkip ?? commits.length);
  const loadMoreError = activePagination?.error ?? null;
  const headSha = firstPage?.headSha ?? gitCwdStatusQuery.data?.headSha ?? null;

  const layout = computeGitGraphLayout(commits);
  const laneWidth = layout.laneCount > 10 ? 10 : 14;
  const graphWidth = Math.max(
    28,
    GRAPH_PADDING_X * 2 + Math.max(0, layout.laneCount - 1) * laneWidth,
  );

  const threadFolderName = activeProject?.title ?? gt`Repository`;

  const handleSelectRepository = (value: string) => {
    if (!panelThreadRef) return;
    useDiffPanelStore
      .getState()
      .selectGitRepository(panelThreadRef, value === THREAD_FOLDER ? null : value);
  };

  const handleRefresh = () => {
    setPagination(null);
    commitLogQuery.refresh();
  };

  const handleOpenCommitDiff = (sha: string) => {
    if (!panelThreadRef) return;
    useDiffPanelStore
      .getState()
      .selectCommit(panelThreadRef, sha, gitRepository?.repositoryPath ?? null);
    useRightPanelStore.getState().open(panelThreadRef, "diff");
  };

  const handleCopySha = (event: MouseEvent, sha: string) => {
    event.stopPropagation();
    void writeTextToClipboard(sha, {
      target: "commit SHA",
      unavailableMessage: msg("Clipboard API is unavailable while copying commit SHA."),
      failureMessage: msg("Failed to copy commit SHA to the clipboard."),
    }).then((copied) => {
      if (!copied) return;
      setCopiedSha(sha);
      window.setTimeout(() => {
        setCopiedSha((current) => (current === sha ? null : current));
      }, 1_500);
    });
  };

  const handleLoadMore = async () => {
    if (!activeThread || !gitCwd || !hasMore || loadingMore || nextSkip === null) return;
    const targetKey = baseKey;
    const skip = nextSkip;
    setLoadingMore(true);
    try {
      const result = await loadCommitLogPage({
        environmentId: activeThread.environmentId,
        input: {
          cwd: gitCwd,
          scope,
          limit: PAGE_SIZE,
          skip,
          ...(debouncedSearch.length > 0 ? { search: debouncedSearch } : {}),
        },
      });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        const error = squashAtomCommandFailure(result);
        setPagination((current) => ({
          baseKey: targetKey,
          extraCommits: current?.baseKey === targetKey ? current.extraCommits : [],
          hasMore: true,
          nextSkip: skip,
          error:
            thrownErrorMessage(error, messages) ?? messages(msg("Failed to load more commits.")),
        }));
        return;
      }
      const page = result.value;
      setPagination((current) => ({
        baseKey: targetKey,
        extraCommits: [
          ...(current?.baseKey === targetKey ? current.extraCommits : []),
          ...page.commits,
        ],
        hasMore: page.hasMore,
        nextSkip: page.nextSkip,
        error: null,
      }));
    } finally {
      setLoadingMore(false);
    }
  };

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      setDebouncedSearch(searchInput.trim());
    } else if (event.key === "Escape" && searchInput.length > 0) {
      event.stopPropagation();
      setSearchInput("");
      setDebouncedSearch("");
    }
  };

  const header = (
    <div className="flex min-w-0 flex-1 items-center gap-1.5">
      <ToggleGroup
        value={[scope]}
        onValueChange={(nextValue) => {
          const picked = nextValue[0];
          if (picked === "all" || picked === "head") {
            setScope(picked);
          }
        }}
        className="shrink-0"
      >
        <Toggle value="all" aria-label={gt`All branches`}>
          <T>All</T>
        </Toggle>
        <Toggle value="head" aria-label={gt`Current branch`}>
          <T>Current</T>
        </Toggle>
      </ToggleGroup>

      {gitRepositories.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button size="xs" variant="ghost-muted" />}
            className="min-w-12 max-w-40 shrink"
            aria-label={gt`Repository: ${{ name: gitRepository?.name ?? threadFolderName }}`}
          >
            <span dir={gitRepository ? "ltr" : "auto"} className="truncate">
              {gitRepository?.name ?? threadFolderName}
            </span>
            <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-80 max-w-72">
            <DropdownMenuRadioGroup
              value={gitRepository?.repositoryPath ?? THREAD_FOLDER}
              onValueChange={handleSelectRepository}
            >
              {threadFolderIsRepo ? (
                <DropdownMenuRadioItem value={THREAD_FOLDER} closeOnClick>
                  <span dir="auto" className="min-w-0 truncate">
                    {threadFolderName}
                  </span>
                </DropdownMenuRadioItem>
              ) : null}
              {gitRepositories.map((repository) => (
                <DropdownMenuRadioItem
                  key={repository.repositoryPath}
                  value={repository.repositoryPath}
                  closeOnClick
                >
                  <span dir="ltr" className="min-w-0 truncate">
                    {repository.name}
                  </span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      <div className="relative ml-auto flex min-w-28 max-w-56 flex-1 items-center">
        <SearchIcon className="pointer-events-none absolute left-2 size-3 text-muted-foreground" />
        <input
          type="text"
          value={searchInput}
          onChange={(event) => setSearchInput(event.target.value)}
          onKeyDown={handleSearchKeyDown}
          placeholder={gt`Search message or SHA...`}
          aria-label={gt`Search commits`}
          className="h-6.5 w-full rounded-md border border-input bg-background/80 pr-6 pl-6.5 text-xs text-foreground outline-none placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25 focus-visible:ring-inset"
        />
        {searchInput.length > 0 ? (
          <button
            type="button"
            onClick={() => {
              setSearchInput("");
              setDebouncedSearch("");
            }}
            aria-label={gt`Clear search`}
            className="absolute right-1.5 inline-flex size-4 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
          >
            <XIcon className="size-3" />
          </button>
        ) : null}
      </div>

      <SharedTooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            onClick={handleRefresh}
            disabled={!commitLogAtom || commitLogQuery.isPending}
            aria-label={gt`Refresh Git Graph`}
          />
        }
        label={gt`Refresh Git Graph`}
      >
        <RefreshIcon className="size-3.5" refreshing={commitLogQuery.isPending} />
      </SharedTooltipTrigger>
    </div>
  );

  return (
    <DiffPanelShell mode="embedded" header={header}>
      <div
        className="@container/git-graph flex min-h-0 flex-1 flex-col overflow-hidden"
        data-testid="git-graph-panel"
      >
        {!canReadFiles ? (
          <div className="flex flex-1 items-center justify-center px-4 text-center text-xs text-muted-foreground">
            {fileAccess.isPending
              ? gt`Checking file access...`
              : (fileAccess.error ?? gt`This connection cannot read local Git history.`)}
          </div>
        ) : !isGitRepo ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 text-center text-xs text-muted-foreground">
            <GitGraphIcon className="size-5 opacity-50" />
            <p>
              <T>This folder is not a Git repository.</T>
            </p>
          </div>
        ) : commitLogQuery.error && firstPage === null ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 text-center text-xs text-muted-foreground">
            <p className="text-destructive">{commitLogQuery.error}</p>
            <Button size="xs" variant="outline" onClick={handleRefresh}>
              <T>Retry</T>
            </Button>
          </div>
        ) : firstPage === null ? (
          <GitGraphLoadingSkeleton />
        ) : commits.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 text-center text-xs text-muted-foreground">
            <GitGraphIcon className="size-5 opacity-50" />
            <p>
              {debouncedSearch.length > 0 ? (
                <T>No commits match your search.</T>
              ) : (
                <T>No commits in this repository yet.</T>
              )}
            </p>
          </div>
        ) : (
          <>
            <div className="flex h-6 shrink-0 items-center gap-2 border-b border-border/60 bg-muted/25 px-2 text-2xs font-medium text-muted-foreground select-none">
              <div style={{ width: graphWidth }} className="shrink-0 pl-1">
                <T>Graph</T>
              </div>
              <div className="min-w-0 flex-1">
                <T>Description</T>
              </div>
              <div className="hidden w-24 shrink-0 text-right @[520px]/git-graph:block">
                <T>Date</T>
              </div>
              <div className="hidden w-28 shrink-0 truncate @[640px]/git-graph:block">
                <T>Author</T>
              </div>
              <div className="w-20 shrink-0 text-right">
                <T>Commit</T>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto">
              <div role="list" aria-label={gt`Commit graph`}>
                {commits.map((commit, index) => {
                  const row = layout.rows[index];
                  if (!row) return null;
                  const laneColor = gitGraphColor(row.colorIndex);
                  const isHead = headSha !== null && commit.sha === headSha;
                  const isSelected = selectedCommitSha === commit.sha;
                  const visibleRefs = commit.refs.slice(0, MAX_INLINE_REFS);
                  const hiddenRefCount = commit.refs.length - visibleRefs.length;
                  const hiddenRefNames =
                    hiddenRefCount > 0
                      ? commit.refs
                          .slice(MAX_INLINE_REFS)
                          .map((refItem) => refItem.name)
                          .join(", ")
                      : "";
                  const relativeDate = formatRelativeTimeLabel(commit.committedAt, messages);

                  return (
                    <div
                      key={commit.sha}
                      role="listitem"
                      tabIndex={0}
                      onClick={() => handleOpenCommitDiff(commit.sha)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          handleOpenCommitDiff(commit.sha);
                        }
                      }}
                      className={cn(
                        "group flex h-7 cursor-pointer items-center gap-2 px-2 text-xs transition-colors outline-none hover:bg-accent/55 focus-visible:bg-accent/70",
                        isSelected && "bg-primary/12 hover:bg-primary/16",
                      )}
                    >
                      <CommitGraphCell
                        row={row}
                        isHead={isHead}
                        laneWidth={laneWidth}
                        width={graphWidth}
                      />

                      <div className="flex min-w-0 flex-1 items-center gap-1.5">
                        {visibleRefs.map((refItem) => (
                          <RefPill
                            key={`${refItem.kind}:${refItem.name}`}
                            refItem={refItem}
                            laneColor={laneColor}
                          />
                        ))}
                        {hiddenRefCount > 0 ? (
                          <SharedTooltipTrigger
                            render={
                              <span className="inline-flex shrink-0 items-center rounded border border-border/80 bg-muted/60 px-1 py-px text-3xs leading-tight text-muted-foreground" />
                            }
                            label={hiddenRefNames}
                          >
                            +{hiddenRefCount}
                          </SharedTooltipTrigger>
                        ) : null}
                        <SharedTooltipTrigger
                          render={
                            <span
                              className={cn(
                                "min-w-0 flex-1 truncate",
                                isHead ? "font-medium text-foreground" : "text-foreground/90",
                              )}
                              dir={textDirection(commit.subject)}
                            />
                          }
                          label={
                            <div className="flex max-w-80 flex-col gap-0.5">
                              <span dir={textDirection(commit.subject)}>{commit.subject}</span>
                              <span className="text-muted-foreground">
                                {commit.authorName} · {relativeDate} · {commit.sha.slice(0, 7)}
                              </span>
                            </div>
                          }
                        >
                          {commit.subject}
                        </SharedTooltipTrigger>
                      </div>

                      <span className="hidden w-24 shrink-0 text-right text-2xs tabular-nums text-muted-foreground @[520px]/git-graph:block">
                        {relativeDate}
                      </span>

                      <span
                        className="hidden w-28 shrink-0 truncate text-2xs text-muted-foreground @[640px]/git-graph:block"
                        dir="auto"
                      >
                        {commit.authorName}
                      </span>

                      <div className="flex w-20 shrink-0 items-center justify-end gap-1">
                        <span className="font-mono text-2xs tabular-nums text-muted-foreground">
                          {commit.sha.slice(0, 7)}
                        </span>
                        <button
                          type="button"
                          onClick={(event) => handleCopySha(event, commit.sha)}
                          aria-label={gt`Copy commit SHA ${{ sha: commit.sha.slice(0, 7) }}`}
                          className={cn(
                            "inline-flex size-4.5 items-center justify-center rounded-sm text-muted-foreground transition-opacity hover:bg-accent hover:text-foreground",
                            copiedSha === commit.sha
                              ? "opacity-100 text-foreground"
                              : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
                          )}
                        >
                          {copiedSha === commit.sha ? (
                            <CheckIcon className="size-3" />
                          ) : (
                            <CopyIcon className="size-3" />
                          )}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              {hasMore || loadMoreError ? (
                <div className="flex flex-col items-center gap-1.5 border-t border-border/40 px-3 py-2.5">
                  {loadMoreError ? (
                    <p className="text-xs text-destructive">{loadMoreError}</p>
                  ) : null}
                  {hasMore ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => void handleLoadMore()}
                      disabled={loadingMore}
                    >
                      {loadingMore ? <T>Loading more commits...</T> : <T>Load more commits</T>}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          </>
        )}
      </div>
    </DiffPanelShell>
  );
}
