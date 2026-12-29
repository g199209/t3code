import { describe, expect, it } from "vite-plus/test";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";

import {
  appendIssueAgentPrompt,
  isIssueContextSectionId,
  issueAgentPrompt,
  issueAgentThread,
  issueComposerContext,
  issueContextSectionId,
} from "./issueAgentTasks.ts";

describe("issueAgentTasks", () => {
  it("picks an active sole linked thread or an explicitly chosen thread", () => {
    const active = {
      id: ThreadId.make("t-1"),
      projectId: ProjectId.make("p-1"),
      title: "Fix login",
      archivedAt: null,
      settled: false,
    };
    const settled = { ...active, id: ThreadId.make("t-2"), settled: true };
    const archived = {
      ...active,
      id: ThreadId.make("t-3"),
      archivedAt: "2026-01-02T00:00:00.000Z",
    };

    expect(issueAgentThread([active])?.id).toBe(active.id);
    expect(issueAgentThread([settled])).toBeUndefined();
    expect(issueAgentThread([archived])).toBeUndefined();
    expect(issueAgentThread([active, settled])).toBeUndefined();
    expect(issueAgentThread([active, settled], settled.id)?.id).toBe(settled.id);
  });

  it("appends and replaces issue helper prompts cleanly", () => {
    const analyze = issueAgentPrompt("analyze");
    const work = issueAgentPrompt("work");

    expect(appendIssueAgentPrompt("", "ask")).toBe("");
    expect(appendIssueAgentPrompt("What about edge cases?", "analyze")).toBe(
      `What about edge cases?\n\n${analyze}`,
    );
    expect(appendIssueAgentPrompt(`What about edge cases?\n\n${analyze}`, "work", analyze)).toBe(
      `What about edge cases?\n\n${work}`,
    );
    expect(appendIssueAgentPrompt(analyze, "ask", analyze)).toBe("");
  });

  it("builds a bounded review-comment composer context record for an issue", () => {
    const record = issueComposerContext(
      {
        tracker: IssueTrackerKind.make("github"),
        scope: "acme/app",
        key: "169",
        displayKey: "#169",
        title: "Crash when opening settings",
        url: "https://github.com/acme/app/issues/169",
        state: "Open",
        labels: ["bug", "desktop"],
      },
      "review-comment_issue-169",
    );

    expect(record.kind).toBe("review-comment");
    expect(record.label).toBe("#169");
    expect(record.sectionId).toBe(
      issueContextSectionId({ tracker: "github", scope: "acme/app", key: "169" }),
    );
    expect(isIssueContextSectionId(record.sectionId)).toBe(true);
    expect(record.filePath).toBe("Issue #169");
    expect(record.rangeLabel).toBe("Crash when opening settings");
    expect(record.text).toContain("https://github.com/acme/app/issues/169");
    expect(record.text).toContain("labels: bug, desktop");
    expect(record.text).toContain("read_issue");
    expect(record.diff).toBe("");
  });
});
