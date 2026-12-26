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

export interface SourceAccount {
  id: string;
  userId: string;
}

export interface WorkMetadata {
  Id: string;
  Name: string;
  OriginalTitle?: string;
  Type: "Movie" | "Series" | "Episode" | "BoxSet" | string;
  SeriesId?: string;
  SeriesName?: string;
  ParentIndexNumber?: number;
  IndexNumber?: number;
  ProductionYear?: number;
  ProviderIds?: Record<string, string>;
}
