import type { EmbyMediaItem } from "../../lib/emby/media";
import type { MediaSource } from "../../lib/mediabrowser/media";
import type { SourceIdentity } from "../../sources/catalog";
import { hasConflictingProviderIds } from "../search/aggregate";
import {
  buildCandidatesFromItem,
  versionCandidateKey,
  type VersionCandidate,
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
  peers: readonly DetailPeerEntry[];
}): CrossServerCandidatesResult {
  const { primarySource, primaryItem, activeEpisode, peers } = params;
  const primaryTarget = activeEpisode ?? primaryItem;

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

  addTarget(primarySource, primaryTarget);

  for (const peer of peers) {
    if (sameSourceAccount(peer.source, primarySource) && peer.item.Id === primaryItem.Id) {
      continue;
    }
    const peerTarget = activeEpisode
      ? matchPeerEpisode(activeEpisode, peer.episodes)
      : peer.item;
    if (!peerTarget) continue;
    addTarget(peer.source, peerTarget);
  }

  return {
    candidates,
    targetByKey,
    matchedTargets,
    hasMultipleServers: serverAccounts.size > 1,
  };
}
