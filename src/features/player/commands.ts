import { t } from "nsh/i18n";
import type { ResolvedPlaybackPlan } from "../../lib/emby/playback";

export interface NativeLoadCommandArgs {
  diagnosticId: number;
  loadGeneration: number;
  url: string;
  headers: Record<string, string>;
  startSeconds: number;
  audioTrack: number | null;
  subtitleTrack: string;
  externalSubtitles: Array<{
    url: string;
    title: string;
    lang: string;
    select: boolean;
  }>;
  paused: boolean;
}

export interface BuiltLoadCommand {
  key: string;
  args: NativeLoadCommandArgs;
}

/** Pure mapping from a resolved playback plan to the native `load` command payload. */
export function buildLoadCommand(
  plan: ResolvedPlaybackPlan | null,
  diagnosticId: number,
  loadGeneration: number,
): BuiltLoadCommand | null {
  if (!plan) return null;
  const generation = plan.loadGeneration ?? loadGeneration;
  return {
    key: `${diagnosticId}:${generation}`,
    args: {
      diagnosticId,
      loadGeneration: generation,
      url: plan.streamUrl,
      headers: plan.headers,
      startSeconds: plan.startSeconds,
      audioTrack: plan.initialAudioMpvId,
      subtitleTrack: plan.initialSubtitleMpvId,
      externalSubtitles: plan.externalSubtitles.map((sub) => ({
        url: sub.url,
        title: sub.title,
        lang: sub.lang,
        select: sub.select,
      })),
      paused: Boolean(plan.startPaused),
    },
  };
}

export interface RouteSwitchOutcome {
  ok: boolean;
  routeName?: string;
  error?: string;
}

/** Converts a route-switch result into the localized toast text, or null when silent. */
export function formatRouteSwitchNotice(result: RouteSwitchOutcome): string | null {
  if (result.ok && result.routeName) {
    return t("routes.switched", { name: result.routeName });
  }
  if (result.error) {
    const reason =
      result.error === "identityMismatch" ? t("routes.identityMismatch") : result.error;
    return t("routes.switchFailed", { reason });
  }
  return null;
}
