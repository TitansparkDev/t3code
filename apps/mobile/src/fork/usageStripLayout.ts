export const USAGE_STRIP_EDGE_PADDING = 4;
export const USAGE_STRIP_CELL_GAP = 2;
export const USAGE_STRIP_MAX_CELL_WIDTH = 88;
export const USAGE_STRIP_MAX_COLLAPSED_CELLS = 5;
export const USAGE_STRIP_COLLAPSE_CONTROL_WIDTH = 48;

export function usageStripCellWidth(width: number, count: number): number {
  if (count === 0) return 0;
  const visibleCount = Math.min(count, USAGE_STRIP_MAX_COLLAPSED_CELLS);
  return Math.min(
    USAGE_STRIP_MAX_CELL_WIDTH,
    (width - USAGE_STRIP_EDGE_PADDING * 2 - USAGE_STRIP_CELL_GAP * (visibleCount - 1)) /
      visibleCount,
  );
}

export function usageStripCollapsedContentWidth(width: number, count: number): number {
  if (count === 0) return 0;
  return (
    usageStripCellWidth(width, count) * count +
    USAGE_STRIP_EDGE_PADDING * 2 +
    USAGE_STRIP_CELL_GAP * (count - 1)
  );
}

export function usageStripCollapsedNeedsScroll(count: number): boolean {
  return count > USAGE_STRIP_MAX_COLLAPSED_CELLS;
}

export function usageStripExpandedCellWidth(width: number, accountCount: number): number {
  if (accountCount === 0) return 0;
  return Math.max(
    USAGE_STRIP_MAX_CELL_WIDTH,
    usageStripCellWidth(width, Math.min(3, accountCount)),
  );
}

export function usageStripHeight(fontScale: number): number {
  return fontScale >= 1.15 ? Math.ceil(72 * fontScale + 8) : 48;
}
