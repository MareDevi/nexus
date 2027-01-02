export interface IdentifiableView {
  Id: string;
}

export function homeSnapshotCacheTtl(hasRemainingBatches: boolean): number | undefined {
  return hasRemainingBatches ? 0 : undefined;
}

export function splitShelfBatches<V extends IdentifiableView>(
  views: readonly V[],
  hiddenIds: ReadonlySet<string>,
  initialSize = 6,
  batchSize = 4,
): V[][] {
  const visible = views.filter((view) => !hiddenIds.has(view.Id));
  if (visible.length === 0) return [];
  const batches: V[][] = [];
  const firstEnd = Math.min(visible.length, Math.max(1, initialSize));
  batches.push(visible.slice(0, firstEnd));
  const step = Math.max(1, batchSize);
  for (let i = firstEnd; i < visible.length; i += step) {
    batches.push(visible.slice(i, i + step));
  }
  return batches;
}

export interface BatchShelfOptions<V, T> {
  initialSize?: number;
  batchSize?: number;
  isCurrent: () => boolean;
  onBatch?: (accumulated: { view: V; items: T[] }[]) => void;
  onError?: (view: V, error: unknown) => void;
}

export async function loadShelvesInBatches<V extends IdentifiableView, T>(
  views: readonly V[],
  hiddenIds: ReadonlySet<string>,
  fetchItems: (view: V) => Promise<T[]>,
  options: BatchShelfOptions<V, T>,
): Promise<{ view: V; items: T[] }[]> {
  const batches = splitShelfBatches(
    views,
    hiddenIds,
    options.initialSize ?? 6,
    options.batchSize ?? 4,
  );
  const accumulated: { view: V; items: T[] }[] = [];

  for (const batch of batches) {
    if (!options.isCurrent()) return accumulated;
    const results = await Promise.all(
      batch.map(async (view) => {
        try {
          const items = await fetchItems(view);
          return { view, items };
        } catch (error) {
          options.onError?.(view, error);
          return { view, items: [] as T[] };
        }
      }),
    );
    if (!options.isCurrent()) return accumulated;
    for (const shelf of results) {
      if (shelf.items.length > 0) accumulated.push(shelf);
    }
    options.onBatch?.([...accumulated]);
  }
  return accumulated;
}
