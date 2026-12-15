export interface ThreadScrollAnchorRow {
  readonly id: string;
  readonly isAnchor: boolean;
}

export interface ThreadScrollTarget {
  readonly index: number;
  readonly id: string;
  readonly rowTop: number | undefined;
}

/**
 * An anchor whose top is already within this many points of the visible viewport top
 * counts as the current anchor, so tapping Up/Down advances to the previous/next anchor.
 */
export const THREAD_SCROLL_TOP_TOLERANCE = 32;

export function resolvePreviousAnchorScrollTarget(input: {
  readonly rows: ReadonlyArray<ThreadScrollAnchorRow>;
  readonly visibleTop: number;
  readonly headerSize: number;
  readonly positionByKey: (key: string) => number | undefined;
}): ThreadScrollTarget | null {
  const { rows, visibleTop, headerSize, positionByKey } = input;
  const threshold = visibleTop - THREAD_SCROLL_TOP_TOLERANCE;
  const boundary = visibleTop + THREAD_SCROLL_TOP_TOLERANCE;
  let sawRowNearOrAboveVisibleTop = false;

  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (!row) continue;
    const rawPosition = positionByKey(row.id);
    const hasPosition = rawPosition !== undefined && Number.isFinite(rawPosition);
    if (hasPosition) {
      const rowTop = headerSize + rawPosition;
      if (rowTop <= boundary) {
        sawRowNearOrAboveVisibleTop = true;
      }
      if (!row.isAnchor) continue;
      if (rowTop < threshold) {
        return { index, id: row.id, rowTop };
      }
      continue;
    }

    // Earlier rows above the current viewport may not be measured yet while scrolled near the end.
    // Once we have passed a measured row at or above the viewport top, the nearest unmeasured
    // anchor above is strictly above the viewport.
    if (row.isAnchor && sawRowNearOrAboveVisibleTop) {
      return { index, id: row.id, rowTop: undefined };
    }
  }

  return null;
}

export function resolveNextAnchorScrollTarget(input: {
  readonly rows: ReadonlyArray<ThreadScrollAnchorRow>;
  readonly visibleTop: number;
  readonly headerSize: number;
  readonly positionByKey: (key: string) => number | undefined;
  readonly sizeByKey?: (key: string) => number | undefined;
}): ThreadScrollTarget | null {
  const { rows, visibleTop, headerSize, positionByKey, sizeByKey } = input;
  const threshold = visibleTop + THREAD_SCROLL_TOP_TOLERANCE;
  const boundary = visibleTop - THREAD_SCROLL_TOP_TOLERANCE;
  let sawRowNearOrBelowVisibleTop = false;

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (!row) continue;
    const rawPosition = positionByKey(row.id);
    const hasPosition = rawPosition !== undefined && Number.isFinite(rawPosition);
    if (hasPosition) {
      const rowTop = headerSize + rawPosition;
      const rawSize = sizeByKey?.(row.id);
      const rowBottom =
        rawSize !== undefined && Number.isFinite(rawSize) && rawSize > 0
          ? rowTop + rawSize
          : rowTop;
      if (rowBottom >= boundary) {
        sawRowNearOrBelowVisibleTop = true;
      }
      if (!row.isAnchor) continue;
      if (rowTop > threshold) {
        return { index, id: row.id, rowTop };
      }
      continue;
    }

    // Later rows below the current viewport may not be measured yet when scrolled near the top.
    // Once we have passed a measured row extending into or below the viewport top, the nearest
    // unmeasured anchor below is strictly below the viewport.
    if (row.isAnchor && sawRowNearOrBelowVisibleTop) {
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
