export interface CatalogPage<T> {
  items: T[];
  totalCount?: number;
  nextCursor: string | null;
}

export type LibrarySortKey = "DateCreated" | "CommunityRating" | "ProductionYear" | "SortName";

export interface MediaCard {
  id: string;
  title: string;
  kind: "movie" | "series" | "episode" | "other";
  series?: string;
  season?: number;
  episode?: number;
  year?: number;
  rating?: number;
  genres?: string[];
  overview?: string;
  progress?: number;
  resumeSeconds?: number;
  durationSeconds?: number;
  image: (size: "portrait" | "landscape" | "hero") => string | null;
}

export interface Collection {
  id: string;
  title: string;
  cover: string | null;
}
