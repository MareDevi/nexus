export interface CatalogPage<T> {
  items: T[];
  totalCount?: number;
  nextCursor: string | null;
}
