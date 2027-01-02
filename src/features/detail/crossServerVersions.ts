import type { EmbyMediaItem } from "../../lib/emby/media";
import type { MediaSource } from "../../lib/mediabrowser/media";
import type { SourceIdentity } from "../../sources/catalog";
import { hasConflictingProviderIds } from "../search/aggregate";
import {
  buildCandidatesFromItem,
  versionCandidateKey,
  type VersionCandidate,
  type VersionDecisionResult,
} from "./versionDecision";

export interface DetailPeerEntry {
  source: SourceIdentity;
  item: EmbyMediaItem;
  episodes: EmbyMediaItem[];
}

export interface ResolvedCandidateTarget {
  source: SourceIdentity;
  item: EmbyMediaItem;
  mediaSource: MediaSource;
}

export interface CrossServerCandidatesResult {
  candidates: VersionCandidate[];
  targetByKey: Map<string, ResolvedCandidateTarget>;
  matchedTargets: Array<{ source: SourceIdentity; item: EmbyMediaItem }>;
  hasMultipleServers: boolean;
}

function sameSourceAccount(a: SourceIdentity, b: SourceIdentity): boolean {
  return a.sourceId === b.sourceId && a.userId === b.userId;
}

/**
 * Matches a primary episode against a peer server's episode list.
 * Matches by Season + Episode number (with provider ID conflict protection).
 */
export function matchPeerEpisode(
  primaryEpisode: EmbyMediaItem,
  peerEpisodes: readonly EmbyMediaItem[],
): EmbyMediaItem | null {
  if (peerEpisodes.length === 0) return null;

  const season = primaryEpisode.ParentIndexNumber;
  const episode = primaryEpisode.IndexNumber;
  const hasNumbers =
    typeof season === "number" &&
    Number.isFinite(season) &&
    typeof episode === "number" &&
    Number.isFinite(episode);

  if (hasNumbers) {
    for (const peerEp of peerEpisodes) {
      if (peerEp.ParentIndexNumber !== season || peerEp.IndexNumber !== episode) continue;
      if (hasConflictingProviderIds(primaryEpisode.ProviderIds, peerEp.ProviderIds)) continue;
      return peerEp;
    }
  }

  return null;
}

/**
 * Collects playable version candidates across the primary server and all loaded peer servers
 * for the currently selected movie or episode, plus a lookup map from candidate key to its
 * originating server, item, and MediaSource.
 */
export function collectCrossServerCandidates(params: {
  primarySource: SourceIdentity;
  primaryItem: EmbyMediaItem;
  activeEpisode: EmbyMediaItem | null;
  activeEpisodeSource?: SourceIdentity;
  activeEpisodeTargets?: ReadonlyArray<{ source: SourceIdentity; item: EmbyMediaItem }>;
  primaryEpisodes?: readonly EmbyMediaItem[];
  peers: readonly DetailPeerEntry[];
}): CrossServerCandidatesResult {
  const {
    primarySource,
    primaryItem,
    activeEpisode,
    activeEpisodeSource,
    activeEpisodeTargets,
    primaryEpisodes,
    peers,
  } = params;

  const candidates: VersionCandidate[] = [];
  const targetByKey = new Map<string, ResolvedCandidateTarget>();
  const matchedTargets: Array<{ source: SourceIdentity; item: EmbyMediaItem }> = [];
  const seenKeys = new Set<string>();
  const serverAccounts = new Set<string>();

  const addTarget = (source: SourceIdentity, item: EmbyMediaItem) => {
    matchedTargets.push({ source, item });
    const built = buildCandidatesFromItem(source, item);
    const sources = item.MediaSources ?? [];
    for (const cand of built) {
      if (seenKeys.has(cand.key)) continue;
      const ms = sources.find(
        (s) => versionCandidateKey({ ...source, itemId: item.Id }, s.Id) === cand.key,
      );
      if (!ms) continue;
      seenKeys.add(cand.key);
      candidates.push(cand);
      targetByKey.set(cand.key, { source, item, mediaSource: ms });
      serverAccounts.add(`${source.sourceId}:${source.userId}`);
    }
  };

  if (activeEpisodeTargets && activeEpisodeTargets.length > 0) {
    for (const target of activeEpisodeTargets) addTarget(target.source, target.item);
    return {
      candidates,
      targetByKey,
      matchedTargets,
      hasMultipleServers: serverAccounts.size > 1,
    };
  }

  if (activeEpisode) {
    const primaryIsActiveEpisode =
      !activeEpisodeSource || sameSourceAccount(activeEpisodeSource, primarySource);
    if (primaryIsActiveEpisode) {
      addTarget(primarySource, activeEpisode);
    } else {
      const matchedPrimary = primaryEpisodes
        ? matchPeerEpisode(activeEpisode, primaryEpisodes)
        : null;
      if (matchedPrimary) addTarget(primarySource, matchedPrimary);
    }
    for (const peer of peers) {
      if (sameSourceAccount(peer.source, primarySource) && peer.item.Id === primaryItem.Id) {
        continue;
      }
      if (
        activeEpisodeSource &&
        sameSourceAccount(peer.source, activeEpisodeSource) &&
        (peer.episodes.length === 0 || peer.episodes.some((episode) => episode.Id === activeEpisode.Id))
      ) {
        addTarget(peer.source, activeEpisode);
      } else {
        const peerTarget = matchPeerEpisode(activeEpisode, peer.episodes);
        if (peerTarget) addTarget(peer.source, peerTarget);
      }
    }
  } else {
    addTarget(primarySource, primaryItem);
    for (const peer of peers) {
      if (sameSourceAccount(peer.source, primarySource) && peer.item.Id === primaryItem.Id) {
        continue;
      }
      if (peer.item.Type === "Series") continue;
      addTarget(peer.source, peer.item);
    }
  }

  return {
    candidates,
    targetByKey,
    matchedTargets,
    hasMultipleServers: serverAccounts.size > 1,
  };
}

/**
 * Resolves the single displayed/played target for a version decision so resume ticks,
 * source, item, and tracks all come from the same selected candidate.
 */
export function resolveSelectedPlaybackTarget(
  cross: CrossServerCandidatesResult,
  decision: VersionDecisionResult,
  fallback: EmbyMediaItem | null,
): {
  source: SourceIdentity | null;
  item: EmbyMediaItem | null;
  resumeTicks: number;
} {
  const selected = decision.selected
    ? (cross.targetByKey.get(decision.selected.candidate.key) ?? null)
    : null;
  const item = selected?.item ?? fallback;
  const ticks = item?.UserData?.PlaybackPositionTicks;
  return {
    source: selected?.source ?? null,
    item,
    resumeTicks: typeof ticks === "number" && ticks > 0 ? ticks : 0,
  };
}
