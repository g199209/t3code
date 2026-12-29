import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { IssueDetail, IssueRef } from "@t3tools/contracts/issue";
import {
  ArrowUpRightIcon,
  BookOpenIcon,
  CopyIcon,
  HammerIcon,
  LinkIcon,
  MessageCircleQuestionIcon,
  MoreHorizontalIcon,
} from "lucide-react";
import { T, useGT } from "gt-react";

import { useOpenLink } from "~/browser/useOpenLink";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { RefreshIcon } from "../ui/refresh-icon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ActOnEnvironmentPicker } from "../pullRequest/PullRequestDetailActions";
import type { PickableEnvironment } from "../pullRequest/pullRequestProjectAssignment.logic";
import { IssueThreadLinks } from "./IssueThreadLinks";

export function IssueActionsMenu({
  environmentId,
  reference,
  detail,
  providerName,
  threadRef,
  linkThreadRef,
  onThreadPickerOpenChange,
  refreshing,
  onRefresh,
  handoff,
  attachesToComposer,
  onAsk,
  onAnalyze,
  onWork,
  canStartThread,
  pickableEnvironments,
  actingEnvironmentId,
  onActingEnvironmentChange,
  copyReference,
}: {
  environmentId: EnvironmentId;
  reference: IssueRef & { readonly host: string };
  detail: Pick<IssueDetail, "url" | "displayKey" | "title">;
  providerName: string;
  threadRef: ScopedThreadRef | null;
  linkThreadRef: ScopedThreadRef | null;
  onThreadPickerOpenChange: (open: boolean) => void;
  refreshing: boolean;
  onRefresh: () => void;
  handoff: string | null;
  attachesToComposer: boolean;
  onAsk: () => void;
  onAnalyze: () => void;
  onWork: () => void;
  canStartThread: boolean;
  pickableEnvironments: ReadonlyArray<PickableEnvironment>;
  actingEnvironmentId: EnvironmentId;
  onActingEnvironmentChange: (environmentId: EnvironmentId) => void;
  copyReference: (value: string, failureTitle: string) => void;
}) {
  const gt = useGT();
  const openLink = useOpenLink(threadRef);
  const triggerLabel = refreshing ? gt`Refreshing issue` : gt`More issue actions`;
  const threadActionDisabled = handoff !== null || (!attachesToComposer && !canStartThread);

  return (
    <Menu>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={<Button aria-label={triggerLabel} size="icon-xs" variant="ghost-muted" />}
          >
            {refreshing ? (
              <RefreshIcon refreshing size="md" />
            ) : (
              <MoreHorizontalIcon className="size-4" />
            )}
          </MenuTrigger>
        }
        label={triggerLabel}
      />
      <MenuPopup align="end" side="bottom">
        <IssueThreadLinks
          display="menu-item"
          environmentId={environmentId}
          reference={reference}
          issue={detail}
          threadRef={linkThreadRef}
          onPickerOpenChange={onThreadPickerOpenChange}
        />
        <MenuItem disabled={refreshing} onClick={onRefresh}>
          <RefreshIcon size="sm" refreshing={refreshing} />
          <T context="verb, menu item">Refresh</T>
        </MenuItem>
        <MenuItem disabled={threadActionDisabled} onClick={onAsk}>
          <MessageCircleQuestionIcon className="mt-1 size-3.5 shrink-0 self-start" />
          <span className="flex min-w-0 flex-col">
            <span>{handoff === "ask" ? gt`Opening...` : gt`Ask a question`}</span>
            <span className="text-xs text-muted-foreground">
              {attachesToComposer
                ? gt`Adds the issue to this thread's composer.`
                : gt`Opens a thread that knows which issue you mean.`}
            </span>
          </span>
        </MenuItem>
        <MenuItem disabled={threadActionDisabled} onClick={onAnalyze}>
          <BookOpenIcon className="mt-1 size-3.5 shrink-0 self-start" />
          <span className="flex min-w-0 flex-col">
            <span>{handoff === "analyze" ? gt`Opening...` : gt`Analyze this issue`}</span>
            <span className="text-xs text-muted-foreground">
              <T>Walk through the background, likely root cause, and options.</T>
            </span>
          </span>
        </MenuItem>
        <MenuItem disabled={threadActionDisabled} onClick={onWork}>
          <HammerIcon className="size-3.5" />
          {handoff === "work"
            ? gt`Opening...`
            : attachesToComposer
              ? gt`Work on in this thread`
              : gt`Work on in a thread`}
        </MenuItem>
        {pickableEnvironments.length > 0 ? (
          <ActOnEnvironmentPicker
            environments={pickableEnvironments}
            value={actingEnvironmentId}
            onChange={onActingEnvironmentChange}
            disabled={handoff !== null}
          />
        ) : null}
        <MenuSeparator />
        <MenuItem onClick={(event) => void openLink(detail.url, { event }).catch(console.error)}>
          <ArrowUpRightIcon className="size-3.5" />
          {gt`Open on ${{ provider: providerName }}`}
        </MenuItem>
        <MenuItem onClick={() => copyReference(detail.url, gt`Could not copy the issue link`)}>
          <LinkIcon className="size-3.5" />
          <T>Copy link</T>
        </MenuItem>
        <MenuItem
          onClick={() => copyReference(detail.displayKey, gt`Could not copy the issue key`)}
        >
          <CopyIcon className="size-3.5" />
          <T>Copy issue key</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
