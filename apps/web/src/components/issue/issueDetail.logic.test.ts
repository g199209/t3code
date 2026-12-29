import { describe, expect, it } from "vite-plus/test";
import { IssueTrackerKind, type IssueComment, type IssueDetail } from "@t3tools/contracts/issue";

import { isIssueSummaryContext, reviewCommentContextLabel } from "~/lib/composerContextRecords";

import {
  buildAnalyzeIssueHandoff,
  buildAskAboutIssueHandoff,
  buildIssueCommentContext,
  buildWorkOnIssueHandoff,
} from "./issueDetail.logic";

const issue: Pick<
  IssueDetail,
  "tracker" | "scope" | "key" | "displayKey" | "title" | "url" | "state" | "labels"
> = {
  tracker: IssueTrackerKind.make("github"),
  scope: "acme/app",
  key: "42",
  displayKey: "#42",
  title: "Fix sidebar flickers when switching threads",
  url: "https://github.com/acme/app/issues/42",
  state: { category: "open", name: "Open" },
  labels: [{ name: "bug", color: "d73a4a", description: null }],
};

describe("issueDetail.logic", () => {
  it("builds an empty-prompt ask handoff with an issue summary context chip", () => {
    const handoff = buildAskAboutIssueHandoff(issue);
    expect(handoff.prompt).toBe("");
    expect(handoff.reviewComments).toHaveLength(1);
    const chip = handoff.reviewComments[0]!;
    expect(isIssueSummaryContext(chip)).toBe(true);
    expect(reviewCommentContextLabel(chip)).toBe("#42");
    expect(chip.text).toContain("https://github.com/acme/app/issues/42");
    expect(chip.text).toContain("labels: bug");
    expect(chip.text).toContain("read_issue");
  });

  it("builds analyze and work handoffs with clear agent instructions", () => {
    const analyze = buildAnalyzeIssueHandoff(issue);
    expect(analyze.prompt).toContain("Analyze this issue");
    expect(analyze.prompt).toContain("Do not change any code");
    expect(analyze.reviewComments).toHaveLength(1);

    const work = buildWorkOnIssueHandoff(issue);
    expect(work.prompt).toContain("Work on this issue");
    expect(work.prompt).toContain("link_issue");
    expect(work.reviewComments).toHaveLength(1);
  });

  it("builds a quoted comment chip with the issue displayKey prefix", () => {
    const comment: IssueComment = {
      id: "c-1",
      author: { login: "octocat", name: null, avatarUrl: null },
      body: "Reproduced on macOS with two windows open.",
      createdAt: "2026-04-10T12:00:00.000Z",
      url: "https://github.com/acme/app/issues/42#issuecomment-1",
    };

    const chip = buildIssueCommentContext(issue, comment);
    expect(chip).not.toBeNull();
    expect(isIssueSummaryContext(chip!)).toBe(false);
    expect(reviewCommentContextLabel(chip!)).toBe("#42 @octocat comment");
    expect(chip!.text).toContain("Reproduced on macOS");
    expect(chip!.text).toContain("https://github.com/acme/app/issues/42#issuecomment-1");
  });

  it("returns null for an empty issue comment", () => {
    const empty: IssueComment = {
      id: "c-empty",
      author: null,
      body: "   ",
      createdAt: "2026-04-10T12:00:00.000Z",
      url: null,
    };
    expect(buildIssueCommentContext(issue, empty)).toBeNull();
  });
});
