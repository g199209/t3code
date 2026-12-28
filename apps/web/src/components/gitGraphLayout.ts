import type { ReviewCommitLogEntry } from "@t3tools/contracts/review";

export const GIT_GRAPH_COLORS = [
  "#0085d9",
  "#d9008f",
  "#00a86b",
  "#d97706",
  "#7c3aed",
  "#0891b2",
  "#e11d48",
  "#4f46e5",
] as const;

export interface GitGraphSegment {
  readonly fromLane: number;
  readonly toLane: number;
  readonly colorIndex: number;
}

export interface GitGraphRowLayout {
  readonly sha: string;
  readonly commitLane: number;
  readonly colorIndex: number;
  readonly isMerge: boolean;
  readonly topSegments: ReadonlyArray<GitGraphSegment>;
  readonly bottomSegments: ReadonlyArray<GitGraphSegment>;
}

export interface GitGraphLayout {
  readonly rows: ReadonlyArray<GitGraphRowLayout>;
  readonly laneCount: number;
}

interface ActiveLane {
  readonly expectedSha: string;
  readonly colorIndex: number;
}

export function gitGraphColor(colorIndex: number): string {
  const normalized =
    ((colorIndex % GIT_GRAPH_COLORS.length) + GIT_GRAPH_COLORS.length) % GIT_GRAPH_COLORS.length;
  return GIT_GRAPH_COLORS[normalized]!;
}

/** Smooth vertical-tangent S-curve between two lane x-coordinates across a half-row. */
export function gitGraphCurvePath(x1: number, y1: number, x2: number, y2: number): string {
  if (x1 === x2) {
    return `M ${x1} ${y1} L ${x2} ${y2}`;
  }
  const dy = y2 - y1;
  const c1y = y1 + dy * 0.65;
  const c2y = y2 - dy * 0.65;
  return `M ${x1} ${y1} C ${x1} ${c1y}, ${x2} ${c2y}, ${x2} ${y2}`;
}

function pickLaneColor(counter: { value: number }, avoid: ReadonlySet<number>): number {
  const paletteSize = GIT_GRAPH_COLORS.length;
  for (let attempt = 0; attempt < paletteSize; attempt += 1) {
    const candidate = (counter.value + attempt) % paletteSize;
    if (!avoid.has(candidate)) {
      counter.value = (candidate + 1) % paletteSize;
      return candidate;
    }
  }
  const fallback = counter.value % paletteSize;
  counter.value = (fallback + 1) % paletteSize;
  return fallback;
}

function adjacentLaneColors(
  lanes: ReadonlyArray<ActiveLane | null>,
  laneIndex: number,
  extraAvoid?: number,
): Set<number> {
  const avoid = new Set<number>();
  if (extraAvoid !== undefined) avoid.add(extraAvoid);
  const left = lanes[laneIndex - 1];
  const right = lanes[laneIndex + 1];
  if (left) avoid.add(left.colorIndex);
  if (right) avoid.add(right.colorIndex);
  return avoid;
}

export function computeGitGraphLayout(
  commits: ReadonlyArray<Pick<ReviewCommitLogEntry, "sha" | "parents">>,
): GitGraphLayout {
  let lanes: Array<ActiveLane> = [];
  const colorCounter = { value: 0 };
  const rows: Array<GitGraphRowLayout> = [];
  let maxLane = -1;

  for (const commit of commits) {
    const matchingLanes: Array<number> = [];
    for (let index = 0; index < lanes.length; index += 1) {
      if (lanes[index]?.expectedSha === commit.sha) {
        matchingLanes.push(index);
      }
    }

    const topSegments: Array<GitGraphSegment> = [];
    let commitLane: number;
    let colorIndex: number;

    if (matchingLanes.length > 0) {
      commitLane = matchingLanes[0]!;
      colorIndex = lanes[commitLane]!.colorIndex;
      topSegments.push({ fromLane: commitLane, toLane: commitLane, colorIndex });
      for (let i = 1; i < matchingLanes.length; i += 1) {
        const extraLane = matchingLanes[i]!;
        topSegments.push({
          fromLane: extraLane,
          toLane: commitLane,
          colorIndex: lanes[extraLane]!.colorIndex,
        });
      }
    } else {
      commitLane = lanes.length;
      colorIndex = pickLaneColor(colorCounter, adjacentLaneColors(lanes, commitLane));
    }

    const matchingSet = new Set(matchingLanes);
    const workingLanes: Array<ActiveLane | null> = lanes.map((lane, index) =>
      matchingSet.has(index) ? null : lane,
    );
    const passThroughOldIndex = new Map<ActiveLane, number>();
    for (let index = 0; index < workingLanes.length; index += 1) {
      const lane = workingLanes[index];
      if (lane !== null && lane !== undefined) {
        passThroughOldIndex.set(lane, index);
        topSegments.push({ fromLane: index, toLane: index, colorIndex: lane.colorIndex });
      }
    }

    const seenParents = new Set<string>();
    const uniqueParents: Array<string> = [];
    for (const parent of commit.parents) {
      if (!seenParents.has(parent)) {
        seenParents.add(parent);
        uniqueParents.push(parent);
      }
    }

    const redirectedPassThroughs: Array<{
      readonly oldIndex: number;
      readonly target: ActiveLane;
      readonly colorIndex: number;
    }> = [];
    const parentEdges: Array<{ readonly target: ActiveLane; readonly colorIndex: number }> = [];

    for (let parentIndex = 0; parentIndex < uniqueParents.length; parentIndex += 1) {
      const parentSha = uniqueParents[parentIndex]!;
      const existingIndex = workingLanes.findIndex((lane) => lane?.expectedSha === parentSha);
      const existing = existingIndex >= 0 ? workingLanes[existingIndex]! : undefined;

      if (existing) {
        if (parentIndex === 0 && existingIndex > commitLane) {
          // Keep the leftmost trunk rail straight and fold the right-hand branch back into it.
          workingLanes[existingIndex] = null;
          passThroughOldIndex.delete(existing);
          while (workingLanes.length <= commitLane) {
            workingLanes.push(null);
          }
          const nextLane: ActiveLane = { expectedSha: parentSha, colorIndex };
          workingLanes[commitLane] = nextLane;
          parentEdges.push({ target: nextLane, colorIndex });
          redirectedPassThroughs.push({
            oldIndex: existingIndex,
            target: nextLane,
            colorIndex: existing.colorIndex,
          });
        } else {
          parentEdges.push({
            target: existing,
            colorIndex: parentIndex === 0 ? colorIndex : existing.colorIndex,
          });
        }
        continue;
      }

      if (parentIndex === 0) {
        while (workingLanes.length <= commitLane) {
          workingLanes.push(null);
        }
        const nextLane: ActiveLane = { expectedSha: parentSha, colorIndex };
        workingLanes[commitLane] = nextLane;
        parentEdges.push({ target: nextLane, colorIndex });
        continue;
      }

      let slot = workingLanes.indexOf(null);
      if (slot === -1) slot = workingLanes.length;
      const branchColor = pickLaneColor(
        colorCounter,
        adjacentLaneColors(workingLanes, slot, colorIndex),
      );
      const nextLane: ActiveLane = { expectedSha: parentSha, colorIndex: branchColor };
      workingLanes[slot] = nextLane;
      parentEdges.push({ target: nextLane, colorIndex: branchColor });
    }

    const nextLanes = workingLanes.filter((lane): lane is ActiveLane => lane !== null);
    const newIndexByLane = new Map<ActiveLane, number>();
    for (let index = 0; index < nextLanes.length; index += 1) {
      newIndexByLane.set(nextLanes[index]!, index);
    }

    const bottomSegments: Array<GitGraphSegment> = [];
    for (const [lane, oldIndex] of passThroughOldIndex) {
      const newIndex = newIndexByLane.get(lane)!;
      bottomSegments.push({
        fromLane: oldIndex,
        toLane: newIndex,
        colorIndex: lane.colorIndex,
      });
    }
    for (const redirected of redirectedPassThroughs) {
      const newIndex = newIndexByLane.get(redirected.target)!;
      bottomSegments.push({
        fromLane: redirected.oldIndex,
        toLane: newIndex,
        colorIndex: redirected.colorIndex,
      });
    }
    for (const edge of parentEdges) {
      const newIndex = newIndexByLane.get(edge.target)!;
      bottomSegments.push({
        fromLane: commitLane,
        toLane: newIndex,
        colorIndex: edge.colorIndex,
      });
    }

    maxLane = Math.max(maxLane, commitLane);
    for (const segment of topSegments) {
      maxLane = Math.max(maxLane, segment.fromLane, segment.toLane);
    }
    for (const segment of bottomSegments) {
      maxLane = Math.max(maxLane, segment.fromLane, segment.toLane);
    }

    rows.push({
      sha: commit.sha,
      commitLane,
      colorIndex,
      isMerge: commit.parents.length > 1,
      topSegments,
      bottomSegments,
    });
    lanes = nextLanes;
  }

  return {
    rows,
    laneCount: rows.length === 0 ? 0 : maxLane + 1,
  };
}
