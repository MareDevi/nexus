export interface CatalogPage<T> {
  items: T[];
  totalCount?: number;
  nextCursor: string | null;
}

export type LibrarySortKey = "DateCreated" | "CommunityRating" | "ProductionYear" | "SortName";

export interface MergedWorkSource {
  sourceId: string;
  sourceName: string;
  serverKind: "emby" | "jellyfin";
  itemId: string;
}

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
  isFavorite?: boolean;
  isPlayed?: boolean;
  sourceId?: string;
  sourceName?: string;
  providerIds?: Record<string, string>;
  mergedSources?: MergedWorkSource[];
  image: (size: "portrait" | "landscape" | "hero" | "logo") => string | null;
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

export interface CatalogQuery {
  parentId?: string;
  sortBy?: LibrarySortKey;
  unwatchedOnly?: boolean;
  favoritesOnly?: boolean;
  cursor?: string;
}

export interface Catalog<T extends WorkMetadata, V> {
  collections(): Promise<V[]>;
  home(views: V[]): Promise<{
    resume: T[];
    nextUp: T[];
    latest: T[];
    shelves: { view: V; items: T[] }[];
  }>;
  shelf?(view: V): Promise<T[]>;
  list(query: CatalogQuery): Promise<CatalogPage<T>>;
  search(query: string): Promise<MediaCard[]>;
  detail(id: string): Promise<T>;
  similar(id: string): Promise<T[]>;
  episodes(item: T): Promise<T[]>;
  setFavorite?(id: string, value: boolean): Promise<void>;
  setPlayed?(id: string, value: boolean): Promise<void>;
  hideFromResume?(id: string): Promise<void>;
}
