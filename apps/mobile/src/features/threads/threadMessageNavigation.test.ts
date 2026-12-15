import { describe, expect, it } from "vite-plus/test";
import {
  resolveNextAnchorScrollTarget,
  resolvePreviousAnchorScrollTarget,
  resolveScrollOffsetForRowTop,
  THREAD_SCROLL_TOP_TOLERANCE,
  type ThreadScrollAnchorRow,
} from "./threadMessageNavigation";

const conversationRows: ReadonlyArray<ThreadScrollAnchorRow> = [
  { id: "msg-user-1", isAnchor: true },
  { id: "run-fold-1", isAnchor: false },
  { id: "msg-assistant-1", isAnchor: false },
  { id: "msg-user-2", isAnchor: true },
  { id: "run-fold-2", isAnchor: false },
  { id: "msg-assistant-2", isAnchor: false },
  { id: "msg-user-3", isAnchor: true },
  { id: "run-fold-3", isAnchor: false },
  { id: "msg-assistant-3", isAnchor: false },
];

describe("resolvePreviousAnchorScrollTarget", () => {
  it("jumps from the bottom of a long reply straight to that turn's user message", () => {
    const positions = new Map<string, number>([
      ["msg-user-1", 0],
      ["run-fold-1", 100],
      ["msg-assistant-1", 160],
      ["msg-user-2", 600],
      ["run-fold-2", 700],
      ["msg-assistant-2", 760],
      ["msg-user-3", 1200],
      ["run-fold-3", 1300],
      ["msg-assistant-3", 1360],
    ]);

    expect(
      resolvePreviousAnchorScrollTarget({
        rows: conversationRows,
        visibleTop: 3200,
        headerSize: 100,
        positionByKey: (key) => positions.get(key),
      }),
    ).toEqual({
      index: 6,
      id: "msg-user-3",
      rowTop: 1300,
    });
  });

  it("steps directly to the previous user message once aligned near the current user message", () => {
    const positions = new Map<string, number>([
      ["msg-user-1", 0],
      ["run-fold-1", 100],
      ["msg-assistant-1", 160],
      ["msg-user-2", 600],
      ["run-fold-2", 700],
      ["msg-assistant-2", 760],
      ["msg-user-3", 1200],
      ["run-fold-3", 1300],
      ["msg-assistant-3", 1360],
    ]);

    // Aligned at msg-user-3 (rowTop = 1300) with 12pt padding -> visibleTop = 1288.
    expect(
      resolvePreviousAnchorScrollTarget({
        rows: conversationRows,
        visibleTop: 1300 - 12,
        headerSize: 100,
        positionByKey: (key) => positions.get(key),
      }),
    ).toEqual({
      index: 3,
      id: "msg-user-2",
      rowTop: 700,
    });

    // Also skips msg-user-3 when visibleTop is just below its top within tolerance.
    expect(
      resolvePreviousAnchorScrollTarget({
        rows: conversationRows,
        visibleTop: 1300 + THREAD_SCROLL_TOP_TOLERANCE - 1,
        headerSize: 100,
        positionByKey: (key) => positions.get(key),
      }),
    ).toEqual({
      index: 3,
      id: "msg-user-2",
      rowTop: 700,
    });
  });

  it("returns null when already at the first user message or all user messages are visible", () => {
    const positions = new Map<string, number>([
      ["msg-user-1", 0],
      ["msg-assistant-1", 120],
    ]);

    expect(
      resolvePreviousAnchorScrollTarget({
        rows: [
          { id: "msg-user-1", isAnchor: true },
          { id: "msg-assistant-1", isAnchor: false },
        ],
        visibleTop: 100,
        headerSize: 100,
        positionByKey: (key) => positions.get(key),
      }),
    ).toBeNull();
  });

  it("falls back to the nearest unmeasured user message above the viewport without being fooled by unmeasured rows below", () => {
    const positions = new Map<string, number>([
      ["msg-user-2", 600],
      ["msg-assistant-2", 700],
      // msg-user-3 is unmeasured, but msg-assistant-3 below has a cached position far below viewport.
      ["msg-assistant-3", 2500],
    ]);

    // Currently aligned at msg-user-2 (rowTop = 700, visibleTop = 688):
    // must ignore unmeasured msg-user-3 below and pick unmeasured msg-user-1 above.
    expect(
      resolvePreviousAnchorScrollTarget({
        rows: conversationRows,
        visibleTop: 688,
        headerSize: 100,
        positionByKey: (key) => positions.get(key),
      }),
    ).toEqual({
      index: 0,
      id: "msg-user-1",
      rowTop: undefined,
    });
  });

  it("returns null when no rows have been measured yet", () => {
    expect(
      resolvePreviousAnchorScrollTarget({
        rows: conversationRows,
        visibleTop: 1000,
        headerSize: 100,
        positionByKey: () => undefined,
      }),
    ).toBeNull();
  });
});

describe("resolveNextAnchorScrollTarget", () => {
  it("steps directly to the next user message and skips assistant replies", () => {
    const positions = new Map<string, number>([
      ["msg-user-1", 0],
      ["run-fold-1", 100],
      ["msg-assistant-1", 160],
      ["msg-user-2", 600],
      ["run-fold-2", 700],
      ["msg-assistant-2", 760],
      ["msg-user-3", 1200],
      ["run-fold-3", 1300],
      ["msg-assistant-3", 1360],
    ]);

    // Aligned at msg-user-1 (rowTop = 100, visibleTop = 100) -> jumps to msg-user-2.
    expect(
      resolveNextAnchorScrollTarget({
        rows: conversationRows,
        visibleTop: 100,
        headerSize: 100,
        positionByKey: (key) => positions.get(key),
      }),
    ).toEqual({
      index: 3,
      id: "msg-user-2",
      rowTop: 700,
    });

    // Aligned at msg-user-2 (rowTop = 700, visibleTop = 688) -> skips msg-user-2 (within 32pt tolerance) and jumps to msg-user-3.
    expect(
      resolveNextAnchorScrollTarget({
        rows: conversationRows,
        visibleTop: 688,
        headerSize: 100,
        positionByKey: (key) => positions.get(key),
      }),
    ).toEqual({
      index: 6,
      id: "msg-user-3",
      rowTop: 1300,
    });
  });

  it("returns null at or below the last user message so the caller can fall back to scroll-to-end", () => {
    const positions = new Map<string, number>([
      ["msg-user-1", 0],
      ["msg-user-2", 600],
      ["msg-user-3", 1200],
      ["msg-assistant-3", 1360],
    ]);

    // Aligned at msg-user-3 (rowTop = 1300, visibleTop = 1288)
    expect(
      resolveNextAnchorScrollTarget({
        rows: conversationRows,
        visibleTop: 1288,
        headerSize: 100,
        positionByKey: (key) => positions.get(key),
      }),
    ).toBeNull();

    // Scrolled deep into msg-assistant-3
    expect(
      resolveNextAnchorScrollTarget({
        rows: conversationRows,
        visibleTop: 2200,
        headerSize: 100,
        positionByKey: (key) => positions.get(key),
      }),
    ).toBeNull();
  });

  it("falls back to an unmeasured user message below a tall reply while ignoring unmeasured holes above", () => {
    const positions = new Map<string, number>([
      // msg-user-1 cached far above; msg-user-2 is unmeasured above the viewport!
      ["msg-user-1", 0],
      // Currently reading inside a huge msg-assistant-2 spanning [760, 3760] in content coords.
      ["msg-assistant-2", 660],
    ]);
    const sizes = new Map<string, number>([
      ["msg-user-1", 60],
      ["msg-assistant-2", 3000],
    ]);

    expect(
      resolveNextAnchorScrollTarget({
        rows: conversationRows,
        visibleTop: 2500,
        headerSize: 100,
        positionByKey: (key) => positions.get(key),
        sizeByKey: (key) => sizes.get(key),
      }),
    ).toEqual({
      index: 6,
      id: "msg-user-3",
      rowTop: undefined,
    });
  });
});

describe("resolveScrollOffsetForRowTop", () => {
  it("aligns the row 12pt below the top bar on Android and clamps at 0", () => {
    expect(
      resolveScrollOffsetForRowTop({
        rowTop: 880,
        anchorTopInset: 104,
        contentTopInsetOffset: 0,
      }),
    ).toBe(764);

    expect(
      resolveScrollOffsetForRowTop({
        rowTop: 104,
        anchorTopInset: 104,
        contentTopInsetOffset: 0,
      }),
    ).toBe(0);
  });

  it("aligns the row 12pt below the top bar on iOS and clamps at -contentTopInsetOffset", () => {
    expect(
      resolveScrollOffsetForRowTop({
        rowTop: 500,
        anchorTopInset: 98,
        contentTopInsetOffset: 98,
      }),
    ).toBe(390);

    expect(
      resolveScrollOffsetForRowTop({
        rowTop: 0,
        anchorTopInset: 98,
        contentTopInsetOffset: 98,
      }),
    ).toBe(-98);
  });
});
