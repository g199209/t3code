import { issueAgentThread, type IssueAgentTask } from "@t3tools/client-runtime/issue-agent-tasks";
import type { IssueDetail } from "@t3tools/contracts/issue";
import { msg, useMessages } from "gt-react-native";

import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { usePullRequestConnected } from "../pull-requests/usePullRequestConnected";
import type { IssueParams } from "./issueParams";
import { useIssueThreads } from "./useIssueThreads";

export function useIssueAgentActions(params: IssueParams, issue: IssueDetail | null) {
  const m = useMessages();
  const links = useIssueThreads(params, issue);
  const connected = usePullRequestConnected(params.environmentId);
  const disabled = links.busy || !issue || (connected && links.isPending && !links.threads.length);
  const chooseThread =
    links.threads.length > 1 ||
    links.threads.some((thread) => thread.settled || thread.archivedAt !== null);

  const start = (task: IssueAgentTask, threadId?: string) => {
    if (disabled) return;
    const thread = issueAgentThread(links.threads, threadId);
    if (threadId && threadId !== "new" && !thread) return;
    if (task === "ask" && thread && (!links.canAsk || thread.archivedAt !== null)) {
      links.openThread(thread);
      return;
    }
    if (!links.canAsk) return;
    void links.ask(thread?.archivedAt ? undefined : thread, task);
  };

  const taskDefinitions: ReadonlyArray<{
    readonly task: IssueAgentTask;
    readonly title: string;
    readonly subtitle?: string;
    readonly icon: string;
  }> = [
    {
      task: "ask",
      title: m(msg("Ask a question")),
      subtitle: m(msg("Opens a thread that knows which issue you mean.")),
      icon: "bubble.left.and.text.bubble.right",
    },
    {
      task: "analyze",
      title: m(msg("Analyze this issue")),
      subtitle: m(msg("Walk through the background, likely root cause, and options.")),
      icon: "book",
    },
    {
      task: "work",
      title: m(msg("Work on in a thread")),
      icon: "wrench.and.screwdriver",
    },
  ];

  const appBarMenuItems = (): ReadonlyArray<AppBarMenuItem> => {
    if (!issue || !links.canAsk) return [];
    return taskDefinitions.map((definition): AppBarMenuItem => {
      if (!chooseThread) {
        return {
          id: `issue-agent:${definition.task}`,
          title: definition.title,
          ...(definition.subtitle ? { subtitle: definition.subtitle } : {}),
          icon: definition.icon,
          disabled,
          onPress: () => start(definition.task),
        };
      }
      const items: AppBarMenuItem[] = [
        {
          id: `issue-agent:${definition.task}:new`,
          title: m(msg("Start a new thread")),
          icon: "plus",
          disabled,
          onPress: () => start(definition.task, "new"),
        },
        ...links.threads.map((thread): AppBarMenuItem => {
          const threadTitle = thread.title || m(msg("Untitled thread"));
          return {
            id: `issue-agent:${definition.task}:${thread.id}`,
            title: threadTitle,
            subtitle: thread.archivedAt
              ? m(msg("Archived thread"))
              : thread.settled
                ? m(msg("Settled thread"))
                : m(msg("Continue thread")),
            icon: "bubble.left.and.bubble.right",
            disabled: disabled || (definition.task !== "ask" && thread.archivedAt !== null),
            onPress: () => start(definition.task, thread.id),
          };
        }),
      ];
      return {
        id: `issue-agent:${definition.task}`,
        title: definition.title,
        icon: definition.icon,
        items,
      };
    });
  };

  return {
    ...links,
    disabled,
    chooseThread,
    start,
    appBarMenuItems,
  };
}
