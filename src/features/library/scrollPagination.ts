import type { ScrollEvent } from "nsh";

export type ScrollMetrics = Pick<ScrollEvent, "offset" | "contentSize" | "size">;

export interface PageState {
  cursor: string | null;
  status: "idle" | "loading" | "failed";
}

export function autoLoadThreshold(rowHeight: number, viewportHeight: number): number {
  return Math.max(rowHeight * 1.5, viewportHeight * 0.5);
}

export function shouldAutoLoadMore(
  metrics: ScrollMetrics,
  page: PageState,
  threshold: number,
): boolean {
  if (page.status !== "idle" || !page.cursor) return false;
  if (metrics.contentSize.height <= 0 || metrics.size.height <= 0) return false;
  const remaining = metrics.contentSize.height - (metrics.offset.y + metrics.size.height);
  return remaining <= threshold;
}
