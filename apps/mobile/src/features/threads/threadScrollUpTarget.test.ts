import { describe, expect, it } from "vite-plus/test";
import {
  resolvePreviousMessageScrollTarget,
  resolveScrollOffsetForRowTop,
  THREAD_SCROLL_UP_TOP_TOLERANCE,
  type ThreadScrollAnchorRow,
} from "./threadScrollUpTarget";

describe("resolvePreviousMessageScrollTarget", () => {
  const rows: ReadonlyArray<ThreadScrollAnchorRow> = [
    { id: "msg-user-1", isMessage: true },
    { id: "run-fold-1", isMessage: false },
    { id: "msg-assistant-1", isMessage: true },
    { id: "msg-user-2", isMessage: true },
    { id: "run-fold-2", isMessage: false },
    { id: "msg-assistant-2", isMessage: true },
  ];

  it("jumps to the start of a long last message when opened at the bottom", () => {
    const positions = new Map<string, number>([
      ["msg-user-1", 0],
      ["run-fold-1", 120],
      ["msg-assistant-1", 180],
      ["msg-user-2", 600],
      ["run-fold-2", 720],
      ["msg-assistant-2", 780],
    ]);

    expect(
      resolvePreviousMessageScrollTarget({
        rows,
        visibleTop: 2200,
        headerSize: 100,
        positionByKey: (key) => positions.get(key),
      }),
    ).toEqual({
      index: 5,
      id: "msg-assistant-2",
      rowTop: 880,
    });
  });

  it("steps to the previous message once aligned near the current message top and skips non-message rows", () => {
    const positions = new Map<string, number>([
      ["msg-user-1", 0],
      ["run-fold-1", 120],
      ["msg-assistant-1", 180],
      ["msg-user-2", 600],
      ["run-fold-2", 720],
      ["msg-assistant-2", 780],
    ]);

    // msg-assistant-2 rowTop = 100 + 780 = 880; visibleTop = 880 + 12 (aligned with 12pt padding)
    // is within THREAD_SCROLL_UP_TOP_TOLERANCE, so Up skips run-fold-2 and targets msg-user-2.
    expect(
      resolvePreviousMessageScrollTarget({
        rows,
        visibleTop: 880 + THREAD_SCROLL_UP_TOP_TOLERANCE - 1,
        headerSize: 100,
        positionByKey: (key) => positions.get(key),
      }),
    ).toEqual({
      index: 3,
      id: "msg-user-2",
      rowTop: 700,
    });
  });

  it("returns null when all messages start within or below the visible viewport top", () => {
    const shortRows: ReadonlyArray<ThreadScrollAnchorRow> = [
      { id: "msg-user-1", isMessage: true },
      { id: "msg-assistant-1", isMessage: true },
    ];
    const positions = new Map<string, number>([
      ["msg-user-1", 0],
      ["msg-assistant-1", 120],
    ]);

    expect(
      resolvePreviousMessageScrollTarget({
        rows: shortRows,
        visibleTop: 100,
        headerSize: 100,
        positionByKey: (key) => positions.get(key),
      }),
    ).toBeNull();
  });

  it("falls back to the nearest unmeasured message above measured rows", () => {
    const positions = new Map<string, number>([
      ["run-fold-2", 720],
      ["msg-assistant-2", 780],
    ]);

    expect(
      resolvePreviousMessageScrollTarget({
        rows,
        visibleTop: 880,
        headerSize: 100,
        positionByKey: (key) => positions.get(key),
      }),
    ).toEqual({
      index: 3,
      id: "msg-user-2",
      rowTop: undefined,
    });
  });

  it("returns null when no rows have been measured yet", () => {
    expect(
      resolvePreviousMessageScrollTarget({
        rows,
        visibleTop: 1000,
        headerSize: 100,
        positionByKey: () => undefined,
      }),
    ).toBeNull();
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
