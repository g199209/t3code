export interface ThreadScrollAnchorRow {
  readonly id: string;
  readonly isMessage: boolean;
}

export interface ThreadScrollUpTarget {
  readonly index: number;
  readonly id: string;
  readonly rowTop: number | undefined;
}

/**
 * A message whose top is already within this many points of the visible viewport top
 * counts as already aligned at the top, so tapping Up advances to the previous message.
 */
export const THREAD_SCROLL_UP_TOP_TOLERANCE = 32;

export function resolvePreviousMessageScrollTarget(input: {
  readonly rows: ReadonlyArray<ThreadScrollAnchorRow>;
  readonly visibleTop: number;
  readonly headerSize: number;
  readonly positionByKey: (key: string) => number | undefined;
}): ThreadScrollUpTarget | null {
  const { rows, visibleTop, headerSize, positionByKey } = input;
  const threshold = visibleTop - THREAD_SCROLL_UP_TOP_TOLERANCE;
  let sawMeasuredRow = false;

  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (!row) continue;
    const rawPosition = positionByKey(row.id);
    const hasPosition = rawPosition !== undefined && Number.isFinite(rawPosition);
    if (hasPosition) {
      sawMeasuredRow = true;
      if (!row.isMessage) continue;
      const rowTop = headerSize + rawPosition;
      if (rowTop < threshold) {
        return { index, id: row.id, rowTop };
      }
      continue;
    }

    // Earlier rows above the current viewport may not be measured yet while scrolled near the end.
    // Once we have passed at least one measured row below, the nearest unmeasured message above is
    // strictly above the viewport.
    if (row.isMessage && sawMeasuredRow) {
      return { index, id: row.id, rowTop: undefined };
    }
  }

  return null;
}

export function resolveScrollOffsetForRowTop(input: {
  readonly rowTop: number;
  readonly anchorTopInset: number;
  readonly contentTopInsetOffset: number;
  readonly topPadding?: number;
}): number {
  const topPadding = input.topPadding ?? 12;
  const minOffset = input.contentTopInsetOffset === 0 ? 0 : -input.contentTopInsetOffset;
  return Math.max(minOffset, input.rowTop - input.anchorTopInset - topPadding);
}
