import { signal } from "nsh";
import { StreamTransport } from "nexus-native";
import type { EmbyMediaItem, EmbySessionAuth } from "../../lib/emby/media";
import { resolveServerKind } from "../../lib/emby/types";
import {
  extractSkipSegmentsFromChapters,
  fetchPlaybackInfo,
  fetchSkipSegments,
  resolvePlaybackPlan,
  type ResolvedPlaybackPlan,
  type SkipSegment,
} from "../../lib/emby/playback";
import { sameSourceItem, type SourceIdentity, type SourceItemRef } from "../../sources/catalog";

export const DEFAULT_PRELOAD_TRIGGER_SECONDS = 90;
export const DEFAULT_PREFETCH_BYTES = 24 * 1024 * 1024; // 24 MiB (~30-60s 1080p)

export type PreloadStatus = "idle" | "fetching" | "caching" | "ready" | "failed";

export interface PreloadedNextEpisode {
  itemId: string;
  sourceRef: SourceItemRef;
  mediaSourceId: string;
  fromStart: boolean;
  accountGeneration?: number;
  status: PreloadStatus;
  plan: ResolvedPlaybackPlan | null;
  skipSegments: SkipSegment[];
  transportStreamId?: string;
  upstreamUrl?: string;
  cachedBytes: number;
}

export const preloadedNextState = signal<PreloadedNextEpisode | null>(null);

let preloadGeneration = 0;

export interface PreloadTriggerInput {
  hasNextEpisode: boolean;
  paused: boolean;
  hasError: boolean;
  durationSeconds: number;
  positionSeconds: number;
  cacheDurationSeconds: number;
  triggerWindowSeconds?: number;
}

export function shouldTriggerNextPreload(input: PreloadTriggerInput): boolean {
  if (!input.hasNextEpisode || input.paused || input.hasError) return false;
  if (!Number.isFinite(input.durationSeconds) || input.durationSeconds <= 0) return false;
  const remaining = Math.max(0, input.durationSeconds - Math.max(0, input.positionSeconds));
  const windowSec = input.triggerWindowSeconds ?? DEFAULT_PRELOAD_TRIGGER_SECONDS;
  if (remaining <= windowSec) return true;
  if (
    Number.isFinite(input.cacheDurationSeconds) &&
    input.cacheDurationSeconds > 0 &&
    input.cacheDurationSeconds >= remaining - 2
  ) {
    return true;
  }
  return false;
}

export interface PreloadDeps {
  sourceIdentity?: SourceIdentity;
  accountGeneration?: number;
  fromStart?: boolean;
  fetchInfo?: typeof fetchPlaybackInfo;
  fetchSegments?: typeof fetchSkipSegments;
  onPlanResolved?: (
    plan: ResolvedPlaybackPlan,
  ) => { plan: ResolvedPlaybackPlan; transportStreamId?: string; upstreamUrl?: string } | null;
  onClearTransport?: (streamId: string) => void;
}

export interface PreloadConsumeMatch {
  sourceId: string;
  userId: string;
  itemId: string;
  mediaSourceId?: string;
  fromStart?: boolean;
  accountGeneration?: number;
  isAlive?: () => boolean;
  releaseOnMismatch?: boolean;
}

function deriveFallbackSourceIdentity(session: EmbySessionAuth): SourceIdentity {
  return {
    sourceId: session.url,
    sourceName: "",
    serverKind: resolveServerKind(session),
    userId: session.userId,
  };
}

let activeCleanupHook: ((streamId: string) => void) | null = null;

export function clearPreloadedNext(): void {
  preloadGeneration++;
  const prev = preloadedNextState();
  if (prev?.transportStreamId && activeCleanupHook) {
    activeCleanupHook(prev.transportStreamId);
  }
  preloadedNextState.set(null);
}

export async function prepareNextEpisodePreload(
  session: EmbySessionAuth,
  nextItem: EmbyMediaItem,
  deps: PreloadDeps = {},
): Promise<PreloadedNextEpisode | null> {
  const identity = deps.sourceIdentity ?? deriveFallbackSourceIdentity(session);
  const sourceRef: SourceItemRef = { ...identity, itemId: nextItem.Id };
  const fromStart = deps.fromStart ?? true;

  const existing = preloadedNextState();
  if (
    existing &&
    sameSourceItem(existing.sourceRef, sourceRef) &&
    existing.fromStart === fromStart &&
    (deps.accountGeneration === undefined || existing.accountGeneration === deps.accountGeneration) &&
    (existing.status === "fetching" || existing.status === "caching" || existing.status === "ready")
  ) {
    return existing;
  }

  if (existing?.transportStreamId && (deps.onClearTransport ?? activeCleanupHook)) {
    (deps.onClearTransport ?? activeCleanupHook)?.(existing.transportStreamId);
  }
  if (deps.onClearTransport) {
    activeCleanupHook = deps.onClearTransport;
  }

  const generation = ++preloadGeneration;
  preloadedNextState.set({
    itemId: nextItem.Id,
    sourceRef,
    mediaSourceId: "",
    fromStart,
    accountGeneration: deps.accountGeneration,
    status: "fetching",
    plan: null,
    skipSegments: [],
    cachedBytes: 0,
  });

  const doFetchInfo = deps.fetchInfo ?? fetchPlaybackInfo;
  const doFetchSegments = deps.fetchSegments ?? fetchSkipSegments;

  try {
    const [playbackInfo, remoteSegments] = await Promise.all([
      doFetchInfo(session, nextItem.Id, { startTimeTicks: 0 }).catch(() => null),
      nextItem.Type === "Episode"
        ? doFetchSegments(session, nextItem.Id).catch(() => [] as SkipSegment[])
        : Promise.resolve([] as SkipSegment[]),
    ]);

    if (generation !== preloadGeneration) return null;

    let plan = resolvePlaybackPlan(session, nextItem, playbackInfo, {
      fromStart,
      targetSource: identity,
    });
    const originalStreamUrl = plan.streamUrl;
    let transportStreamId: string | undefined;
    let upstreamUrl: string | undefined;
    let status: PreloadStatus = "ready";

    if (deps.onPlanResolved) {
      const wrapped = deps.onPlanResolved(plan);
      if (wrapped) {
        plan = wrapped.plan;
        transportStreamId = wrapped.transportStreamId;
        upstreamUrl = wrapped.upstreamUrl ?? (transportStreamId ? originalStreamUrl : undefined);
        if (transportStreamId) status = "caching";
      }
    }

    const skipSegments =
      remoteSegments.length > 0
        ? remoteSegments
        : extractSkipSegmentsFromChapters(plan.chapters, plan.durationSeconds);

    const nextState: PreloadedNextEpisode = {
      itemId: nextItem.Id,
      sourceRef,
      mediaSourceId: plan.mediaSourceId,
      fromStart,
      accountGeneration: deps.accountGeneration,
      status,
      plan,
      skipSegments,
      transportStreamId,
      upstreamUrl,
      cachedBytes: 0,
    };
    preloadedNextState.set(nextState);
    return nextState;
  } catch {
    if (generation === preloadGeneration) {
      preloadedNextState.set({
        itemId: nextItem.Id,
        sourceRef,
        mediaSourceId: "",
        fromStart,
        accountGeneration: deps.accountGeneration,
        status: "failed",
        plan: null,
        skipSegments: [],
        cachedBytes: 0,
      });
    }
    return null;
  }
}

export function createNativeTransportHooks(
  prefetchBytes = DEFAULT_PREFETCH_BYTES,
): Pick<PreloadDeps, "onPlanResolved" | "onClearTransport"> {
  return {
    onPlanResolved(plan) {
      try {
        const streamId = `next-${plan.itemId}-${Date.now().toString(36)}`;
        const localUrl = StreamTransport.registerStream(
          streamId,
          plan.streamUrl,
          JSON.stringify(plan.headers ?? {}),
        );
        if (!localUrl) return null;
        StreamTransport.prefetch(streamId, prefetchBytes);
        return {
          plan: {
            ...plan,
            streamUrl: localUrl,
          },
          transportStreamId: streamId,
          upstreamUrl: plan.streamUrl,
        };
      } catch {
        return null;
      }
    },
    onClearTransport(streamId) {
      try {
        StreamTransport.unregisterStream(streamId);
      } catch {
        // Ignore cleanup failure when native module is unavailable
      }
    },
  };
}

export function releaseTransportStream(streamId: string | null | undefined): void {
  if (!streamId) return;
  try {
    StreamTransport.unregisterStream(streamId);
  } catch {
    // Ignore cleanup failure
  }
}

export function consumePreloadedNext(match: string | PreloadConsumeMatch): {
  plan: ResolvedPlaybackPlan;
  skipSegments: SkipSegment[];
  transportStreamId?: string;
  upstreamUrl?: string;
} | null {
  const current = preloadedNextState();
  if (!current) return null;

  if (typeof match === "string") {
    if (current.itemId !== match || !current.plan) {
      return null;
    }
  } else {
    const sameItem = sameSourceItem(current.sourceRef, match);
    const mediaSourceMatches =
      !match.mediaSourceId || current.mediaSourceId === match.mediaSourceId;
    const fromStartMatches =
      match.fromStart === undefined || current.fromStart === match.fromStart;
    const genMatches =
      match.accountGeneration === undefined ||
      current.accountGeneration === undefined ||
      current.accountGeneration === match.accountGeneration;
    const alive = match.isAlive ? match.isAlive() : true;

    if (!current.plan || !sameItem || !mediaSourceMatches || !fromStartMatches || !genMatches || !alive) {
      if (match.releaseOnMismatch) {
        clearPreloadedNext();
      }
      return null;
    }
  }

  preloadGeneration++;
  preloadedNextState.set(null);
  return {
    plan: current.plan,
    skipSegments: current.skipSegments,
    transportStreamId: current.transportStreamId,
    upstreamUrl: current.upstreamUrl,
  };
}
