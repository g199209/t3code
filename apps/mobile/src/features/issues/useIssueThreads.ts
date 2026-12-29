import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  appendIssueAgentPrompt,
  issueAgentPrompt,
  issueComposerContext,
  type IssueAgentTask,
} from "@t3tools/client-runtime/issue-agent-tasks";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { visibleLinkedThreads } from "@t3tools/client-runtime/state/threads";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { IssueDetail, IssueLinkedThreadsResult } from "@t3tools/contracts/issue";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import {
  StackActions,
  useNavigation,
  useNavigationState,
  useRoute,
} from "@react-navigation/native";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { uuidv4 } from "../../lib/uuid";
import { useEnvironmentServerConfig } from "../../state/entities";
import { issueEnvironment } from "../../state/issues";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import {
  createNewTaskDraft,
  getComposerDraftSnapshot,
  insertComposerDraftContext,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import { usePullRequestConnected } from "../pull-requests/usePullRequestConnected";
import { useOpenThread } from "../threads/thread-inspector-navigation";
import { issueTarget, type IssueParams } from "./issueParams";

type LinkedThread = IssueLinkedThreadsResult["threads"][number];

export function useIssueThreads(params: IssueParams, issue: IssueDetail | null) {
  const m = useMessages();
  const gt = useGT();
  const target = issueTarget(params);
  const config = useEnvironmentServerConfig(target.environmentId);
  const supported = config?.environment.capabilities.issueLinkedThreads === true;
  const host = issue?.host ?? params.host;
  const reference =
    host !== undefined
      ? {
          environmentId: target.environmentId,
          input: {
            tracker: target.input.tracker,
            host,
            scope: target.input.scope,
            key: target.input.key,
          },
        }
      : null;
  const key = reference ? JSON.stringify(reference) : "";
  const route = useRoute();
  const focused = useNavigationState((state) => state.routes[state.index]?.key === route.key);
  const relations = useEnvironmentQuery(
    reference && supported && focused ? issueEnvironment.linkedThreads(reference) : null,
  );
  const [lastRelations, setLastRelations] = useState({ key, data: relations.data });
  if (relations.data && (lastRelations.key !== key || relations.data !== lastRelations.data)) {
    setLastRelations({ key, data: relations.data });
  }
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const hidingAnywhere = useAtomValue(environmentThreadShells.anyEnvironmentHidingAtom);
  const loadedThreadRefs = useAtomValue(
    environmentThreadShells.environmentThreadRefsAtom(target.environmentId),
  );
  const threads = visibleLinkedThreads(
    (relations.data ?? (lastRelations.key === key ? lastRelations.data : null))?.threads ?? [],
    target.environmentId,
    loadedThreadRefs,
    hiddenKeys,
    hidingAnywhere,
  );
  const connected = usePullRequestConnected(params.environmentId);
  const canOperate = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const canAsk = !connected || canOperate;
  const navigation = useNavigation();
  const pending = useRef(false);
  const previousPrompts = useRef(new Map<string, string>());
  const openExistingThread = useOpenThread();
  const openThread = (thread: LinkedThread) => {
    openExistingThread({ environmentId: params.environmentId, threadId: thread.id });
  };
  const openThreadRoute = (destination: ReactNavigation.RootParamList["Thread"]) => {
    navigation.dispatch(StackActions.push("Thread", destination));
  };
  const [busy, setBusy] = useState(false);

  const ask = async (thread?: LinkedThread, task: IssueAgentTask = "ask") => {
    if (!issue || !canAsk || pending.current) return;
    pending.current = true;
    setBusy(true);
    const result = await settlePromise(async () => {
      await waitForComposerDraftsLoaded();
      const draftKey = thread
        ? scopedThreadKey(target.environmentId, ThreadId.make(thread.id))
        : createNewTaskDraft({
            environmentId: target.environmentId,
            projectId: target.input.projectId,
          });
      const context = issueComposerContext(
        {
          tracker: issue.tracker,
          scope: issue.scope,
          key: issue.key,
          displayKey: issue.displayKey,
          title: issue.title,
          url: issue.url,
          state: issue.state.name,
          labels: issue.labels.map((label) => label.name),
        },
        uuidv4(),
      );
      const draft = getComposerDraftSnapshot(draftKey);
      const attached = draft.context?.records.some(
        (record) =>
          record.kind === "review-comment" &&
          !("payload" in record) &&
          record.sectionId === context.sectionId &&
          record.filePath === context.filePath,
      );
      if (
        !attached &&
        !insertComposerDraftContext(
          draftKey,
          {
            text: `${formatComposerContextReference(context)} `,
            context: { version: 1, records: [context] },
          },
          { text: draft.text, start: draft.text.length, end: draft.text.length },
        )
      ) {
        throw new Error(gt`Remove some context from this thread's draft, then try again.`);
      }
      const withContext = getComposerDraftSnapshot(draftKey);
      setComposerDraftText(
        draftKey,
        appendIssueAgentPrompt(withContext.text, task, previousPrompts.current.get(draftKey)),
      );
      previousPrompts.current.set(draftKey, issueAgentPrompt(task));
      if (thread) {
        openThread(thread);
      } else {
        openThreadRoute({
          draft: { draftId: draftKey, title: gt`Ask about ${{ key: issue.displayKey }}` },
        });
      }
    });
    pending.current = false;
    setBusy(false);
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      Dialog.alert(
        gt`Couldn't open a thread`,
        cause instanceof Error ? (errorDisplayMessage(cause, m) ?? cause.message) : gt`Try again.`,
      );
    }
  };

  return {
    ...relations,
    threads,
    canAsk,
    busy,
    ask,
    openThread,
  };
}
