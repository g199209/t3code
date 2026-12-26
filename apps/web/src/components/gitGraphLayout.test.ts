import { describe, expect, it } from "vite-plus/test";

import {
  computeGitGraphLayout,
  GIT_GRAPH_COLORS,
  gitGraphColor,
  gitGraphCurvePath,
} from "./gitGraphLayout";

describe("computeGitGraphLayout", () => {
  it("handles an empty commit list", () => {
    expect(computeGitGraphLayout([])).toEqual({ rows: [], laneCount: 0 });
  });

  it("lays out a linear history on a single lane", () => {
    const layout = computeGitGraphLayout([
      { sha: "c3", parents: ["c2"] },
      { sha: "c2", parents: ["c1"] },
      { sha: "c1", parents: [] },
    ]);

    expect(layout.laneCount).toBe(1);
    expect(layout.rows.map((row) => row.commitLane)).toEqual([0, 0, 0]);
    expect(layout.rows[0]?.topSegments).toEqual([]);
    expect(layout.rows[0]?.bottomSegments).toEqual([{ fromLane: 0, toLane: 0, colorIndex: 0 }]);
    expect(layout.rows[1]?.topSegments).toEqual([{ fromLane: 0, toLane: 0, colorIndex: 0 }]);
    expect(layout.rows[1]?.bottomSegments).toEqual([{ fromLane: 0, toLane: 0, colorIndex: 0 }]);
    expect(layout.rows[2]?.topSegments).toEqual([{ fromLane: 0, toLane: 0, colorIndex: 0 }]);
    expect(layout.rows[2]?.bottomSegments).toEqual([]);
  });

  it("keeps the primary trunk lane straight and folds a merged branch back into it", () => {
    const layout = computeGitGraphLayout([
      { sha: "m1", parents: ["a2", "b1"] },
      { sha: "b1", parents: ["a1"] },
      { sha: "a2", parents: ["a1"] },
      { sha: "a1", parents: [] },
    ]);

    expect(layout.laneCount).toBe(2);
    expect(layout.rows[0]?.isMerge).toBe(true);
    expect(layout.rows[0]?.commitLane).toBe(0);
    expect(layout.rows[0]?.bottomSegments).toEqual([
      { fromLane: 0, toLane: 0, colorIndex: 0 },
      { fromLane: 0, toLane: 1, colorIndex: 1 },
    ]);

    expect(layout.rows[1]?.commitLane).toBe(1);
    expect(layout.rows[1]?.colorIndex).toBe(1);
    expect(layout.rows[1]?.bottomSegments).toEqual([
      { fromLane: 0, toLane: 0, colorIndex: 0 },
      { fromLane: 1, toLane: 1, colorIndex: 1 },
    ]);

    // a2 stays straight on trunk lane 0 (color 0) while lane 1 (color 1) folds back into lane 0.
    expect(layout.rows[2]?.commitLane).toBe(0);
    expect(layout.rows[2]?.colorIndex).toBe(0);
    expect(layout.rows[2]?.bottomSegments).toEqual([
      { fromLane: 1, toLane: 0, colorIndex: 1 },
      { fromLane: 0, toLane: 0, colorIndex: 0 },
    ]);

    // Base commit a1 continues on trunk lane 0 with the trunk color.
    expect(layout.rows[3]?.commitLane).toBe(0);
    expect(layout.rows[3]?.colorIndex).toBe(0);
    expect(layout.rows[3]?.topSegments).toEqual([{ fromLane: 0, toLane: 0, colorIndex: 0 }]);
    expect(layout.rows[3]?.bottomSegments).toEqual([]);
  });

  it("keeps adjacent rows continuous across parallel unmerged branch tips and lane compaction", () => {
    const layout = computeGitGraphLayout([
      { sha: "tip-a", parents: ["base"] },
      { sha: "tip-b", parents: ["b1"] },
      { sha: "tip-c", parents: ["c1"] },
      { sha: "b1", parents: ["base"] },
      { sha: "c1", parents: ["base"] },
      { sha: "base", parents: [] },
    ]);

    expect(layout.laneCount).toBe(3);
    // Every bottom lane output at row i must match the incoming top lane positions at row i+1.
    for (let i = 0; i < layout.rows.length - 1; i += 1) {
      const outgoing = new Set(layout.rows[i]!.bottomSegments.map((segment) => segment.toLane));
      const incoming = new Set(layout.rows[i + 1]!.topSegments.map((segment) => segment.fromLane));
      expect(incoming).toEqual(outgoing);
    }
    expect(layout.rows[3]?.commitLane).toBe(1);
    expect(layout.rows[4]?.commitLane).toBe(1);
    expect(layout.rows[5]?.commitLane).toBe(0);
    expect(layout.rows[5]?.colorIndex).toBe(0);
  });

  it("wraps palette colors and generates straight or cubic SVG paths", () => {
    expect(gitGraphColor(0)).toBe(GIT_GRAPH_COLORS[0]);
    expect(gitGraphColor(GIT_GRAPH_COLORS.length)).toBe(GIT_GRAPH_COLORS[0]);
    expect(gitGraphCurvePath(10, 0, 10, 14)).toBe("M 10 0 L 10 14");
    expect(gitGraphCurvePath(10, 14, 24, 28)).toContain("C 10");
  });
});
