import type { IssueDetail, IssueState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { issueActorDisplayName, issueScopeLabel, issueWriteAccess } from "./issuePresentation.ts";

describe("issue labels", () => {
  it("uses a ProjeX project name when known and keeps repository paths for git trackers", () => {
    const project = { tracker: "projex", scope: "org-id/space-id" };
    expect(issueScopeLabel({ ...project, scopeName: "项目名称" })).toBe("项目名称");
    expect(issueScopeLabel(project)).toBeNull();
    expect(issueScopeLabel({ tracker: "github", scope: "owner/repo" })).toBe("owner/repo");
  });

  it("prefers a ProjeX name without changing other trackers' actor labels", () => {
    const actor = { login: "user-id", name: " 张三 ", avatarUrl: null };
    expect(issueActorDisplayName("projex", actor)).toBe("张三");
    expect(issueActorDisplayName("projex", { ...actor, name: " " })).toBeUndefined();
    expect(issueActorDisplayName("github", actor)).toBeUndefined();
  });
});

const workflow: ReadonlyArray<IssueState> = [
  { category: "open", name: "Backlog" },
  { category: "open", name: "Todo" },
  { category: "open", name: "In Progress" },
  { category: "closed", name: "Done", closeReason: "completed" },
  { category: "closed", name: "Canceled", closeReason: "canceled" },
  { category: "closed", name: "Duplicate", closeReason: "duplicate" },
];

function issue(overrides: { writable?: boolean; setState?: boolean; states?: typeof workflow }) {
  return {
    writable: overrides.writable ?? true,
    state: { category: "open", name: "Todo" },
    states: overrides.states ?? workflow,
    capabilities: {},
    viewerPermissions: { setState: overrides.setState ?? true },
  } as unknown as IssueDetail;
}

describe("issueWriteAccess", () => {
  it("offers every other state of the issue's workflow, in the tracker's order", () => {
    expect(issueWriteAccess(issue({}), true).states.map((state) => state.name)).toEqual([
      "Backlog",
      "In Progress",
      "Done",
      "Canceled",
      "Duplicate",
    ]);
  });

  it("offers no state when the issue cannot be moved", () => {
    expect(issueWriteAccess(issue({ setState: false }), true).states).toEqual([]);
    expect(issueWriteAccess(issue({ writable: false }), true).states).toEqual([]);
    expect(issueWriteAccess(issue({}), false).states).toEqual([]);
    expect(issueWriteAccess(issue({ states: [] }), true).states).toEqual([]);
  });
});
