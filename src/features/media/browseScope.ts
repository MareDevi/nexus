import { signal } from "nsh";
import { activeServer, multiServerBrowseEnabled, savedServers } from "../../lib/config";
import type { MediaServerKind } from "../../lib/mediabrowser/types";

export type BrowseScope =
  | { mode: "all" }
  | { mode: "source"; sourceId: string; userId: string }
  | { mode: "library"; sourceId: string; userId: string; libraryId: string };

export interface ServerFetchStatus {
  sourceId: string;
  sourceName: string;
  serverKind: MediaServerKind;
  status: "loading" | "ready" | "failed" | "timeout";
  attemptId: number;
  error?: string;
}

export const browseScope = signal<BrowseScope>({ mode: "all" });
export const browseScopeGeneration = signal<number>(0);

export function browseScopeKey(scope: BrowseScope): string {
  switch (scope.mode) {
    case "all":
      return "all";
    case "source":
      return JSON.stringify(["source", scope.sourceId, scope.userId]);
    case "library":
      return JSON.stringify(["library", scope.sourceId, scope.userId, scope.libraryId]);
  }
}

export function effectiveBrowseScope(): BrowseScope {
  if (!multiServerBrowseEnabled() || savedServers().length <= 1) {
    const srv = activeServer();
    return {
      mode: "source",
      sourceId: srv?.id ?? "",
      userId: srv?.userId ?? "",
    };
  }
  return browseScope();
}

export function setBrowseScope(next: BrowseScope): void {
  browseScope.set(next);
  browseScopeGeneration.update((gen) => gen + 1);
}
