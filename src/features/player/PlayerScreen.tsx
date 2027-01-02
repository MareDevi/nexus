import { overlayMotion, reducedMotion, scrubTrackMotion, transientFeedbackMotion, transition } from "../../theme/motion";
import { uiLayout } from "../../theme/layout";
import { computeBufferSegment } from "./bufferBar";
import { MotionPopover } from "../../components/MotionPopover";
import { t } from "nsh/i18n";
import {
  cleanup,
  computed,
  effect,
  pixelRatio,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  type KeyEvent,
  type NativeComponentRef,
} from "nsh";
import { currentWindow } from "nsh/desktop";
import {
  Button,
  PopoverContent,
  Separator,
  Slider,
  Spinner,
  toast,
} from "nsh-shadcn";
import { MpvSurface, type MpvOutputEvent } from "./MpvSurface";
import { isActiveRecoveryPhase } from "./recovery";
import { DanmakuOverlay, isDanmakuSupported } from "./DanmakuOverlay";
import { DanmakuPopover } from "./DanmakuPopover";
import { EpisodeSidebar } from "./EpisodeSidebar";
import { DanmakuPlaybackSync } from "./danmaku/playbackSync";
import {
  applyTaskRifeDowngrade,
  classifyRifeOutput,
  confirmTaskRifeApplied,
  FrameDropWatchdog,
  refreshRifeCapabilities,
  runAiSelfTest,
  resolveDesiredTaskRifeTier,
  rifeAutoInterveneDismissed,
  rifeBackendUnavailable,
  rifeEffectiveTier,
  rifeModelId,
  rifePrefs,
  rifeTaskOverride,
  undoTaskRifeDowngrade,
  type InterpolationTier,
} from "./rife";
import {
  clearDanmakuSession,
  danmakuComments,
  danmakuLoading,
  danmakuOffsetSec,
  danmakuPrefs,
  loadDanmakuForWork,
} from "./danmaku/store";
import {
  isExternalMpvConfigActive,
  playbackAutoSkipIntro,
  playbackCacheMaxMb,
  playbackHwdec,
  playbackMpvConfigDir,
  playbackShaders,
  playbackSubFontsDir,
} from "./preferences";
import {
  findPresetByShortcut,
  formatShaderSummary,
  resolveActiveShaderPreset,
  resolveAllShaderPresets,
  type ResolvedShaderPreset,
} from "./shaders";
import { persistAppConfig } from "../../lib/config";
import { logger } from "../../lib/logger";
import { activeServer, savedServers } from "../../lib/emby/store";
import { resolveServerForSource } from "../../lib/emby/sourceSession";
import {
  getRouteMetrics,
  normalizeServerRoutes,
  probeServerRoutes,
  resolveActiveRoute,
} from "../../lib/mediabrowser/routes";
import { routePlayerKeyEvent } from "./keyRouting";
import { buildLoadCommand, formatRouteSwitchNotice } from "./commands";
import {
  buildSystemMediaSnapshot,
  sharedSystemMedia,
  type SystemMediaHandlers,
} from "./systemMedia";
import { setMusicFocusVideoPauseHandler } from "../music/store";
import { pauseNextEpisodePrefetch, preloadedNextState } from "./preload";
import {
  activeVisibleSkipSegment,
  applyMpvState,
  applyMpvStats,
  applyMpvTracks,
  clearOsdHoverRegion,
  dismissNextEpisodeCountdown,
  dismissSkipSegment,
  findActiveChapter,
  formatCacheSizeMb,
  formatPlaybackClock,
  formatResolutionTag,
  handlePlaybackInterruption,
  hasMeaningfulPointerMove,
  isCurrentOutputEvent,
  playerActivePopover,
  playerActiveSource,
  playerBuffering,
  playerBufferPercent,
  playerCacheDuration,
  playerCurrentItem,
  playerDuration,
  playerError,
  playerLoadGeneration,
  beginVideoLoad,
  playerInternalHold,
  playerVideoPhase,
  playerLoading,
  playerMuted,
  playerNextCountdown,
  playerNextEpisode,
  playerSeriesEpisodes,
  playerSeriesEpisodesLoading,
  playerOsdVisible,
  playerPaused,
  playbackDiagnosticId,
  playerPlan,
  playerPosition,
  playerPrepareFailure,
  playerRecoveryNotice,
  playerRecoveryState,
  playerRouteSwitching,
  playerScrubPreview,
  notePlayerSeek,
  playerSelectedAudioId,
  playerSelectedSubId,
  playerSpeed,
  playerStats,
  playerStatsVisible,
  playerTracks,
  playerVolume,
  playEpisodeFromList,
  playNextEpisodeNow,
  pokePlayerOsd,
  reportDiscretePlayerEvent,
  resetOsdInteractionState,
  retryCurrentPlaybackRoute,
  retryPreparedPlayback,
  selectPlayerAudioTrack,
  selectPlayerSubtitleTrack,
  setActivePlayerPopover,
  setPointerInOsd,
  setOsdFocus,
  skipSegmentKey,
  SPEED_PRESETS,
  switchPlaybackRoute,
  type PlayerPopoverId,
} from "./store";

export interface PlayerScreenProps {
  onExit: () => void;
}

export function PlayerScreen(props: PlayerScreenProps) {
  let rootRef: { focus: () => void } | null = null;
  const popoverTriggerRefs: Partial<Record<PlayerPopoverId, { focus: () => void } | null>> = {};
  let surfaceRef: NativeComponentRef | null = null;
  const danmakuSupported = isDanmakuSupported();
  const danmakuSync = new DanmakuPlaybackSync();
  let danmakuListVersion = 0;
  let lastLoadedKey: string | null = null;
  let lastPreloadedUrl: string | null = null;
  let lastDanmakuWorkKey: string | null = null;
  let lastDanmakuEnabled = danmakuPrefs().enabled;
  let lastAutoSkippedKey: string | null = null;
  let lastPointerPos: { x: number; y: number } | null = null;

  function focusPlayerRoot() {
    rootRef?.focus();
  }

  function restorePopoverFocus(popover: PlayerPopoverId | null) {
    const trigger = popover ? popoverTriggerRefs[popover] : null;
    if (trigger) {
      trigger.focus();
    } else {
      focusPlayerRoot();
    }
  }

  const menuHeight = signal(360);
  function sizePlayerMenu({ available }: { available: { height: number } }) {
    // Reserve the popover padding and border outside the scrolling content.
    menuHeight.set(Math.max(0, Math.min(360, available.height - 22)));
  }
  const output = signal<MpvOutputEvent | null>(null);
  const outputStats = computed(() => {
    const info = output();
    if (!info || info.diagnosticId !== playbackDiagnosticId()) return null;
    const source = info.dolbyVision
      ? `Dolby Vision${info.profile ? ` P${info.profile}` : ""}`
      : info.sourceTrc === "pq" ? "HDR (PQ)"
      : info.sourceTrc === "hlg" ? "HDR (HLG)"
      : info.sourceTrc === "unknown" ? t("player.detecting")
      : `SDR (${info.sourceTrc})`;
    return {
      source: [
        t("player.videoSource", { source }),
        info.dolbyVision ? t(info.mappingConfigured ? "player.dvConfigured" : "player.dvMissing") : "",
      ].filter(Boolean).join(" · "),
      output: [
        t("player.videoOutput", { output: info.hdr ? "HDR10" : "SDR" }),
        info.hdr ? "BT.2020 · PQ" : "BT.709",
        `${info.bitDepth}-bit`,
        info.peakNits ? t("player.targetPeak", { nits: info.peakNits }) : "",
        info.backend,
      ].filter(Boolean).join(" · "),
    };
  });
  const isExternalMpv = computed(() => isExternalMpvConfigActive(playbackMpvConfigDir()));
  const allShaderPresets = computed(() => resolveAllShaderPresets(playbackShaders()));
  const activeShaderPreset = computed(() => resolveActiveShaderPreset(playbackShaders()));

  const renderWait = signal<"hidden" | "short" | "long" | "slow">("hidden");
  effect(() => {
    const phase = playerVideoPhase();
    renderWait.set("hidden");
    if (phase === "ready" || playerError()) return;
    const show = setTimeout(() => renderWait.set("short"), 300);
    const detail = setTimeout(() => renderWait.set("long"), 3000);
    const slow = setTimeout(() => renderWait.set("slow"), 10000);
    return () => {
      clearTimeout(show);
      clearTimeout(detail);
      clearTimeout(slow);
    };
  });

  const canDisableShaders = computed(() => !isExternalMpv() && activeShaderPreset().shaders.length > 0);
  const loadingMessage = computed(() => {
    if (playerLoading()) return t("player.connectingStream");
    if (playerBuffering() && playerBufferPercent() > 0 && playerBufferPercent() < 100) {
      return t("player.bufferingPercent", { percent: playerBufferPercent() });
    }
    if (playerInternalHold() && !playerBuffering()) {
      if (playerVideoPhase() === "switchingShaders") return t("player.switchingShaders");
      if (renderWait() === "long" || renderWait() === "slow") {
        if (canDisableShaders()) return t("player.preparingShaders");
        return t("player.slowFrame");
      }
      return t("player.waitingForFrame");
    }
    return isActiveRecoveryPhase(playerRecoveryState().phase)
      ? t("player.recoveryRetrying")
      : t("player.buffering");
  });

  function shaderPresetDisplayName(preset: ResolvedShaderPreset): string {
    return preset.nameKey ? t(preset.nameKey as Parameters<typeof t>[0]) : preset.name;
  }

  function handleSelectShaderPreset(preset: ResolvedShaderPreset) {
    const current = playbackShaders();
    playbackShaders.set({
      ...current,
      activePresetId: preset.id,
    });
    persistAppConfig();
    sendCommand("setShaders", { shaders: preset.shaders });
    setActivePlayerPopover(null);
    focusPlayerRoot();
    if (!playerLoading() && !playerInternalHold() && !playerBuffering() && !playerError()) {
      pauseCue.pulse(t("shaders.switchedCue", { name: shaderPresetDisplayName(preset) }));
    }
    pokePlayerOsd();
  }

  const win = (() => {
    try {
      return currentWindow();
    } catch {
      return null;
    }
  })();

  const isFullscreen = computed(() => win?.state()?.mode === "fullScreen");

  function dispatchLoad() {
    if (!surfaceRef) return;
    const command = buildLoadCommand(playerPlan(), playbackDiagnosticId(), playerLoadGeneration());
    if (!command || lastLoadedKey === command.key) return;
    lastLoadedKey = command.key;
    beginVideoLoad();
    surfaceRef.command("load", command.args as unknown as Record<string, unknown>);
  }

  effect(() => {
    const plan = playerPlan();
    if (plan) {
      dispatchLoad();
    }
  });

  effect(() => {
    const notice = playerRecoveryNotice();
    if (!notice) return;
    toast(notice);
    playerRecoveryNotice.set(null);
  });

  effect(() => {
    const pre = preloadedNextState();
    const url = pre?.plan?.streamUrl ?? null;
    const currentUrl = playerPlan()?.streamUrl ?? null;
    if (!surfaceRef) return;
    if (url && url !== lastPreloadedUrl && url !== currentUrl) {
      lastPreloadedUrl = url;
      surfaceRef.command("preloadNext", { url });
    } else if (!url && lastPreloadedUrl !== null) {
      lastPreloadedUrl = null;
      surfaceRef.command("clearPreload", {});
    }
  });

  // Load danmaku bound to the playback task's source identity (not global activeServer)
  effect(() => {
    if (!danmakuSupported) return;
    const item = playerCurrentItem();
    const source = playerActiveSource();
    const dur = playerDuration();
    const enabled = danmakuPrefs().enabled;

    if (!item || !source || !playerPlan()) {
      lastDanmakuWorkKey = null;
      lastDanmakuEnabled = enabled;
      clearDanmakuSession();
      danmakuSync.clear();
      return;
    }

    const workKey = `${source.sourceId}:${source.userId ?? ""}:${item.Id}`;
    const becameEnabled = enabled && !lastDanmakuEnabled;
    lastDanmakuEnabled = enabled;

    if (workKey !== lastDanmakuWorkKey) {
      if (dur > 0) {
        lastDanmakuWorkKey = workKey;
        danmakuSync.clear();
        if (enabled) {
          void loadDanmakuForWork(source.sourceId, item, dur);
        } else {
          clearDanmakuSession();
        }
      }
      return;
    }

    if (
      becameEnabled &&
      dur > 0 &&
      untracked(danmakuComments).length === 0 &&
      !untracked(danmakuLoading)
    ) {
      void loadDanmakuForWork(source.sourceId, item, dur);
    }
  });

  // Push loaded danmaku list to native overlay (decoupled from playback position ticks)
  effect(() => {
    if (!danmakuSupported) return;
    const comments = danmakuComments();
    danmakuListVersion += 1;
    danmakuSync.loadList(danmakuListVersion, comments, {
      position: untracked(playerPosition),
      paused: untracked(playerPaused),
      buffering: untracked(playerBuffering),
      internalHold: untracked(playerInternalHold),
      rate: untracked(playerSpeed),
    });
  });

  // Sync discrete playback transitions (pause, buffering, render hold, rate) immediately.
  effect(() => {
    if (!danmakuSupported || !danmakuPrefs().enabled || !danmakuComments().length) return;
    const paused = playerPaused();
    const buffering = playerBuffering();
    const internalHold = playerInternalHold();
    const rate = playerSpeed();
    danmakuSync.syncClock({
      position: untracked(playerPosition),
      paused,
      buffering,
      internalHold,
      rate,
    });
  });

  // Only re-anchor on periodic mpv time-pos updates when measured drift exceeds threshold.
  effect(() => {
    if (!danmakuSupported || !danmakuPrefs().enabled || !danmakuComments().length) return;
    const position = playerPosition();
    danmakuSync.syncPositionIfDrifted({
      position,
      paused: untracked(playerPaused),
      buffering: untracked(playerBuffering),
      internalHold: untracked(playerInternalHold),
      rate: untracked(playerSpeed),
    });
  });

  const danmakuOverlayConfig = computed(() => ({
    ...danmakuPrefs(),
    offsetSec: danmakuOffsetSec(),
  }));

  const danmakuScaleFactor = computed(() => {
    const factor = win?.state()?.scaleFactor ?? pixelRatio();
    return Number.isFinite(factor) && factor > 0 ? factor : 1;
  });

  cleanup(() => {
    danmakuSync.attach(null);
  });

  const dropWatchdog = new FrameDropWatchdog();
  let surfaceReady = false;
  let lastSentRifeSig: string | null = null;

  let rifeRequestId = 0;
  let unfilteredSamples = 0;
  cleanup(() => { rifeRequestId++; });

  function applyRifeToSurface(tier: InterpolationTier) {
    const payload = { ...rifePrefs(), tier };
    const sig = JSON.stringify(payload);
    if (!surfaceRef || !surfaceReady || sig === lastSentRifeSig) return;
    lastSentRifeSig = sig;
    dropWatchdog.reset();
    unfilteredSamples = 0;
    const requestId = ++rifeRequestId;
    const surface = surfaceRef;
    const send = () => surface.command("setRife", { ...payload, requestId });
    if (tier === "ai") {
      const backend = untracked(refreshRifeCapabilities).activeBackend;
      if (backend === "vsncnn" || backend === "vsov") {
        // A failing plugin must stay in the disposable Python process.
        void runAiSelfTest().then((result) => {
          if (requestId !== rifeRequestId || surface !== surfaceRef) return;
          if (result.ok && result.backend === backend) send();
          else rifeBackendUnavailable.set(result.errorCode || "backend-unavailable");
        });
        return;
      }
    }
    send();
  }

  function handleUndoRifeDowngrade() {
    const restoredTier = undoTaskRifeDowngrade();
    dropWatchdog.reset();
    applyRifeToSurface(restoredTier);
    toast(t("rife.undoDowngradeToast"));
    focusPlayerRoot();
    pokePlayerOsd();
  }

  function formatRifeTierName(tier: InterpolationTier): string {
    if (tier === "ai") return `${t("rife.tierAi")} (${rifeModelId(rifePrefs().quality)})`;
    if (tier === "native-smooth") return t("rife.tierNative");
    return t("rife.tierOff");
  }

  effect(() => {
    const targetTier = resolveDesiredTaskRifeTier();
    applyRifeToSurface(targetTier);
  });

  function sendCommand(name: string, args: Record<string, unknown> = {}) {
    surfaceRef?.command(name, args);
  }

  function handleSetPaused(nextPaused: boolean) {
    if (playerPaused() === nextPaused) return;
    focusPlayerRoot();
    pokePlayerOsd();
    playerPaused.set(nextPaused);
    sendCommand("setPaused", { paused: nextPaused });
    if (!playerLoading() && !playerInternalHold() && !playerBuffering() && !playerError()) {
      pauseCue.pulse(nextPaused ? t("player.pauseLabel") : t("player.playLabel"));
    }
  }

  function handleTogglePause() {
    handleSetPaused(!playerPaused());
  }

  function handleSeekAbsolute(seconds: number) {
    const dur = playerDuration();
    const clamped = Math.max(0, dur > 0 ? Math.min(dur, seconds) : seconds);
    playerPosition.set(clamped);
    notePlayerSeek();
    sendCommand("seek", { seconds: clamped });
    if (danmakuSupported) {
      danmakuSync.seek(clamped, {
        paused: playerPaused(),
        buffering: playerBuffering(),
        internalHold: playerInternalHold(),
        rate: playerSpeed(),
      });
    }
    sharedSystemMedia.notifySeeked("video", clamped);
    reportDiscretePlayerEvent("TimeUpdate");
    focusPlayerRoot();
    pokePlayerOsd();
  }

  function handleSeekRelative(delta: number) {
    const next = Math.max(0, playerPosition() + delta);
    const dur = playerDuration();
    const clamped = dur > 0 ? Math.min(dur, next) : next;
    playerPosition.set(clamped);
    notePlayerSeek();
    sendCommand("seekRelative", { seconds: delta });
    if (danmakuSupported) {
      danmakuSync.seek(clamped, {
        paused: playerPaused(),
        buffering: playerBuffering(),
        internalHold: playerInternalHold(),
        rate: playerSpeed(),
      });
    }
    sharedSystemMedia.notifySeeked("video", clamped);
    reportDiscretePlayerEvent("TimeUpdate");
    focusPlayerRoot();
    pokePlayerOsd();
  }

  function handleVolumeChange(vol: number) {
    const clamped = Math.round(Math.max(0, Math.min(100, vol)));
    playerVolume.set(clamped);
    if (clamped > 0 && playerMuted()) {
      playerMuted.set(false);
      sendCommand("setMute", { muted: false });
    }
    sendCommand("setVolume", { volume: clamped });
    reportDiscretePlayerEvent("VolumeChange");
  }

  function handleToggleMute() {
    const next = !playerMuted();
    playerMuted.set(next);
    sendCommand("setMute", { muted: next });
    reportDiscretePlayerEvent("VolumeChange");
    focusPlayerRoot();
    pokePlayerOsd();
  }

  function handleSetSpeed(speed: number) {
    playerSpeed.set(speed);
    sendCommand("setSpeed", { speed });
    setActivePlayerPopover(null);
    focusPlayerRoot();
  }

  function handleSelectAudio(mpvId: number) {
    selectPlayerAudioTrack(mpvId);
    sendCommand("setAudioTrack", { id: mpvId });
    reportDiscretePlayerEvent("AudioTrackChange");
    setActivePlayerPopover(null);
    focusPlayerRoot();
  }

  function handleSelectSubtitle(mpvId: string) {
    selectPlayerSubtitleTrack(mpvId);
    sendCommand("setSubtitleTrack", { id: mpvId });
    reportDiscretePlayerEvent("SubtitleTrackChange");
    setActivePlayerPopover(null);
    focusPlayerRoot();
  }

  function handleToggleFullscreen() {
    const next = !isFullscreen();
    lastPointerPos = null;
    resetOsdInteractionState();
    focusPlayerRoot();
    win?.setMode(next ? "fullScreen" : "normal");
    pokePlayerOsd();
  }

  function handleExitPlayer() {
    sharedSystemMedia.release("video");
    if (danmakuSupported) {
      danmakuSync.clear();
    }
    if (isFullscreen()) {
      win?.setMode("normal");
    }
    sendCommand("stop");
    props.onExit();
  }

  const systemMediaHandlers: SystemMediaHandlers = {
    onPlay: () => handleSetPaused(false),
    onPause: () => handleSetPaused(true),
    onPlayPause: () => handleTogglePause(),
    onStop: () => handleExitPlayer(),
    onNext: () => {
      void playNextEpisodeNow();
    },
    onSeekRelative: (offsetSeconds) => handleSeekRelative(offsetSeconds),
    onSeekAbsolute: (positionSeconds) => handleSeekAbsolute(positionSeconds),
    onSetVolume: (volume) => handleVolumeChange(volume),
    onSetRate: (rate) => handleSetSpeed(rate),
    onRaise: () => focusPlayerRoot(),
  };

  effect(() => {
    sharedSystemMedia.claim("video", systemMediaHandlers);
    return () => {
      sharedSystemMedia.release("video");
    };
  });

  effect(() => {
    setMusicFocusVideoPauseHandler(() => {
      handleSetPaused(true);
    });
    return () => {
      setMusicFocusVideoPauseHandler(null);
    };
  });

  const activeBaseServer = computed(() => {
    const source = playerActiveSource();
    if (source) {
      const resolved = resolveServerForSource(source);
      if (resolved) return resolved;
    }
    const active = activeServer();
    if (!active) return null;
    return savedServers().find((s) => s.id === active.id) ?? active;
  });

  effect(() => {
    sharedSystemMedia.sync(
      "video",
      buildSystemMediaSnapshot({
        item: playerCurrentItem(),
        server: activeBaseServer(),
        paused: playerPaused(),
        loading: playerLoading() || playerInternalHold(),
        error: playerError(),
        durationSeconds: playerDuration(),
        positionSeconds: playerPosition(),
        rate: playerSpeed(),
        volume: playerVolume(),
        muted: playerMuted(),
        canGoNext: Boolean(playerNextEpisode()),
      }),
    );
  });

  function handleKeyDown(e: KeyEvent) {
    const route = routePlayerKeyEvent(e, {
      activePopover: playerActivePopover(),
      scrubbing: playerScrubPreview() !== null,
      hasNextCountdown: playerNextCountdown() !== null,
    });
    switch (route.kind) {
      case "pass-to-popover":
      case "ignore":
        return;
      case "close-popover": {
        const closed = playerActivePopover();
        setActivePlayerPopover(null);
        restorePopoverFocus(closed);
        return;
      }
      case "cancel-scrub":
        playerScrubPreview.set(null);
        focusPlayerRoot();
        pokePlayerOsd();
        return;
      case "mpv-or-shader-key":
        if (isExternalMpv()) {
          sendCommand("keypress", { key: route.mpvKey });
        } else {
          const matched = findPresetByShortcut(route.mpvKey, playbackShaders());
          if (matched) {
            handleSelectShaderPreset(matched);
          }
        }
        return;
      case "player-shortcut":
        switch (route.action.type) {
          case "togglePause":
            handleTogglePause();
            break;
          case "seekRelative":
            handleSeekRelative(route.action.seconds);
            break;
          case "volumeDelta":
            handleVolumeChange(playerVolume() + route.action.delta);
            break;
          case "toggleMute":
            handleToggleMute();
            break;
          case "toggleFullscreen":
            handleToggleFullscreen();
            break;
          case "toggleStats":
            playerStatsVisible.set(!playerStatsVisible());
            pokePlayerOsd();
            break;
          case "skipActiveSegment": {
            const seg = activeSkipSeg();
            if (seg) {
              handleSeekAbsolute(seg.endSeconds);
              dismissSkipSegment(seg);
            }
            break;
          }
          case "escape":
            if (isFullscreen()) {
              handleToggleFullscreen();
            } else {
              handleExitPlayer();
            }
            break;
        }
        return;
    }
  }

  const controls = overlayMotion(playerOsdVisible);
  const pauseCue = transientFeedbackMotion();
  const scrubMotion = scrubTrackMotion(() => playerScrubPreview() !== null);
  const displayPos = computed(() => playerScrubPreview() ?? playerPosition());
  const activeSkipSeg = computed(() => !playerInternalHold() && playerScrubPreview() === null ? activeVisibleSkipSegment(playerPosition()) : null);

  const skipPrompt = overlayMotion(() => !!activeSkipSeg() && playerNextCountdown() === null);
  const nextPrompt = overlayMotion(() => playerNextCountdown() !== null && !!playerNextEpisode());

  effect(() => {
    if (!controls.mounted()) {
      queueMicrotask(() => {
        clearOsdHoverRegion("top");
        clearOsdHoverRegion("bottom");
      });
    }
  });
  effect(() => {
    if (!skipPrompt.mounted()) {
      queueMicrotask(() => clearOsdHoverRegion("skip"));
    }
  });
  effect(() => {
    if (!nextPrompt.mounted()) {
      queueMicrotask(() => clearOsdHoverRegion("next"));
    }
  });
  const skipLabel = computed<string>(previous => activeSkipSeg()?.label ?? previous ?? "");
  const countdown = computed<number>(previous => playerNextCountdown() ?? previous ?? 0);
  const nextTitle = computed<string>(previous => {
    const ep = playerNextEpisode();
    if (!ep) return previous ?? "";
    const epTag = ep.IndexNumber
      ? `${ep.ParentIndexNumber ? `S${String(ep.ParentIndexNumber).padStart(2, "0")}` : ""}E${String(ep.IndexNumber).padStart(2, "0")}`
      : "";
    return epTag ? `${epTag} · ${ep.Name}` : ep.Name;
  });

  effect(() => {
    const seg = activeSkipSeg();
    if (!seg || seg.kind !== "intro" || !playbackAutoSkipIntro()) return;
    const key = `${playerPlan()?.itemId ?? ""}:${skipSegmentKey(seg)}`;
    if (lastAutoSkippedKey === key) return;
    lastAutoSkippedKey = key;
    handleSeekAbsolute(seg.endSeconds);
  });

  const activeChapter = computed(() => {
    const plan = playerPlan();
    return plan ? findActiveChapter(plan.chapters, displayPos()) : null;
  });

  const audioItems = computed(() => {
    const liveTracks = playerTracks();
    const liveAudio = liveTracks.filter((track) => track.type === "audio");
    if (liveAudio.length > 0) {
      return liveAudio.map((track) => ({
        mpvId: track.id,
        label:
          [track.title, track.lang?.toUpperCase(), track.codec?.toUpperCase()]
            .filter(Boolean)
            .join(" · ") || t("player.audioTrackFallback", { id: track.id }),
      }));
    }
    return (playerPlan()?.audioTracks ?? []).map((track) => ({
      mpvId: track.mpvId,
      label: track.label,
    }));
  });

  const subItems = computed(() => {
    const liveTracks = playerTracks();
    const liveSub = liveTracks.filter((track) => track.type === "sub");
    if (liveSub.length > 0) {
      return liveSub.map((track) => ({
        mpvId: String(track.id),
        label:
          [track.title, track.lang?.toUpperCase(), track.codec?.toUpperCase()]
            .filter(Boolean)
            .join(" · ") || t("player.subtitleTrackFallback", { id: track.id }),
        badge: track.external ? t("player.externalBadge") : "",
      }));
    }
    return (playerPlan()?.subtitleTracks ?? [])
      .filter((track) => track.mpvId !== null)
      .map((track) => ({
        mpvId: String(track.mpvId),
        label: track.label,
        badge: track.isExternal ? t("player.externalBadge") : "",
      }));
  });

  const availableRoutes = computed(() => {
    const srv = activeBaseServer();
    return srv ? normalizeServerRoutes(srv) : [];
  });
  const currentActiveRoute = computed(() => {
    const srv = activeBaseServer();
    return srv ? resolveActiveRoute(srv) : null;
  });
  const probingPlayerRoutes = signal(false);

  async function handleSwitchRoute(routeId: string) {
    setActivePlayerPopover(null);
    focusPlayerRoot();
    const res = await switchPlaybackRoute(routeId, { reason: "manual" });
    const notice = formatRouteSwitchNotice(res);
    if (notice) toast(notice);
  }

  async function handleProbePlayerRoutes() {
    const srv = activeBaseServer();
    if (!srv || probingPlayerRoutes()) return;
    probingPlayerRoutes.set(true);
    try {
      await probeServerRoutes(srv);
    } finally {
      probingPlayerRoutes.set(false);
    }
  }

  async function handleManualSwitchRouteFromError() {
    const res = await switchPlaybackRoute(undefined, { reason: "manual" });
    const notice = formatRouteSwitchNotice(res);
    if (notice) {
      toast(notice);
    } else if (!res.ok) {
      setActivePlayerPopover("routes");
    }
  }

  function handleRetryFromError() {
    focusPlayerRoot();
    const failure = playerPrepareFailure();
    if (failure) {
      if (failure.retryable) void retryPreparedPlayback();
      return;
    }
    retryCurrentPlaybackRoute();
  }

  const bufferSegment = computed(() =>
    computeBufferSegment(playerPosition(), playerCacheDuration(), playerDuration()),
  );

  return (
    // Ghost buttons inherit this foreground over the dark video scrim, even in light mode.
    <View
      class="text-white dark:text-foreground"
      ref={(node) => {
        rootRef = node as { focus: () => void } | null;
        if (rootRef) {
          setTimeout(() => rootRef?.focus(), 0);
        }
      }}
      focusable
      captureKeys="all"
      onLayout={() => focusPlayerRoot()}
      onKeyDown={handleKeyDown}
      onMouseMove={(e) => {
        if (!hasMeaningfulPointerMove(lastPointerPos, e.pagePosition)) return;
        lastPointerPos = e.pagePosition;
        pokePlayerOsd();
      }}
      style={{
        flex: 1,
        position: "relative",
        overflow: "hidden",
      }}
    >
      {/* Zero-copy native video surface */}
      <MpvSurface
        ref={(node) => {
          surfaceRef = node;
          dispatchLoad();
        }}
        hwdec={playbackHwdec()}
        cacheMaxMb={playbackCacheMaxMb()}
        subFontsDir={playbackSubFontsDir()}
        mpvConfigDir={playbackMpvConfigDir()}
        initialShaders={isExternalMpv() ? [] : activeShaderPreset().shaders}
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
        }}
        onReady={() => {
          surfaceReady = true;
          lastSentRifeSig = null;
          focusPlayerRoot();
          dispatchLoad();
          applyRifeToSurface(resolveDesiredTaskRifeTier());
        }}
        onState={(ev) => applyMpvState(ev)}
        onTracks={(ev) => applyMpvTracks(ev)}
        onStats={(ev) => {
          if (!applyMpvStats(ev) || playerInternalHold()) return;
          if (ev.rifeRequestId !== rifeRequestId) return;
          const tier = resolveDesiredTaskRifeTier();
          if (!ev.rifeApplied) {
            if (tier === "ai") rifeBackendUnavailable.set("apply-failed");
            return;
          }
          if (tier === "ai") {
            const output = classifyRifeOutput(rifePrefs(), ev);
            if (output === "unfiltered" && !playerPaused() && !playerBuffering()
              && !playerLoading() && !playerRouteSwitching() && playerScrubPreview() === null) {
              if (++unfilteredSamples >= 3) rifeBackendUnavailable.set("no-interpolated-output");
              return;
            }
            unfilteredSamples = 0;
            if (output === "bypass") confirmTaskRifeApplied("off");
            if (output === "active") confirmTaskRifeApplied("ai");
          } else {
            confirmTaskRifeApplied(tier);
          }
          const action = dropWatchdog.evaluate({
            nowMs: Date.now(),
            droppedFrames: ev.droppedFrames,
            fps: ev.fps,
            paused: playerPaused(),
            aiActive: rifeEffectiveTier() === "ai",
            buffering: playerBuffering(),
            cacheDurationSeconds: playerCacheDuration(),
            seekingOrSwitching: playerRouteSwitching() || playerScrubPreview() !== null,
            dismissedForTask: rifeAutoInterveneDismissed(),
          });
          if (action === "pause-prefetch") {
            pauseNextEpisodePrefetch();
          } else if (action === "downgrade") {
            applyTaskRifeDowngrade("sustained-frame-drops");
            applyRifeToSurface("native-smooth");
            toast(t("rife.autoDowngradeNotice"));
          }
        }}
        onOutput={(ev) => {
          if (!isCurrentOutputEvent(ev)) return;
          output.set(ev);
        }}
        onError={(ev) => void handlePlaybackInterruption(ev)}
        onDebug={(ev) => {
          if ((ev.kind === "setShaders" || ev.kind === "initShaders") && ev.ok === false) {
            toast(t("shaders.applyFailed"));
          }
        }}
      />

      {/* Transparent, pointer-transparent GPU-composited danmaku overlay */}
      {danmakuSupported ? (
        <DanmakuOverlay
          ref={(node) => {
            danmakuSync.attach(node);
          }}
          config={danmakuOverlayConfig()}
          scaleFactor={danmakuScaleFactor()}
          onError={(ev) => {
            logger.warn("danmaku", "Native danmaku overlay reported a render error", {
              code: `danmaku.${ev.code || "render_error"}`,
              error: ev.detail,
            });
          }}
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
          }}
        />
      ) : null}

      {/* Clickable center stage for play/pause toggle */}
      <View
        onMouseEnter={() => {
          if (playerActivePopover() !== null) return;
          resetOsdInteractionState();
          focusPlayerRoot();
        }}
        onMouseMove={(e) => {
          if (playerActivePopover() !== null) return;
          if (!hasMeaningfulPointerMove(lastPointerPos, e.pagePosition)) return;
          lastPointerPos = e.pagePosition;
          resetOsdInteractionState();
          focusPlayerRoot();
          pokePlayerOsd();
        }}
        onPress={() => {
          focusPlayerRoot();
          handleTogglePause();
        }}
        style={{
          position: "absolute",
          top: 76,
          left: 0,
          right: 0,
          bottom: 112,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {!playerError() && (playerLoading() || playerBuffering() || renderWait() !== "hidden") ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 10,
              paddingLeft: 16,
              paddingRight: 18,
              paddingTop: 10,
              paddingBottom: 10,
              borderRadius: 99,
              backgroundColor: "rgba(12, 12, 15, 0.78)",
              borderWidth: 1,
              borderColor: "rgba(255, 255, 255, 0.14)",
            }}
          >
            {reducedMotion() ? null : <Spinner />}
            <Text style={{ color: "#f4f4f5", fontSize: 13 }}>
              {loadingMessage()}
            </Text>
            {renderWait() === "slow" && !playerBuffering() && canDisableShaders() ? (
              <Button
                label={t("player.disableShaders")}
                variant="secondary"
                size="sm"
                onPress={() => {
                  const off = allShaderPresets().find(p => p.id === "off");
                  if (off) handleSelectShaderPreset(off);
                }}
              />
            ) : null}
          </View>
        ) : null}

        {!playerLoading() && !playerInternalHold() && !playerBuffering() && !playerError() && pauseCue.mounted() ? (
          <View style={pauseCue.style}>
            <Text style={pauseCue.textStyle}>{pauseCue.label()}</Text>
          </View>
        ) : null}

        {playerError() ? (
          <View
            class="rounded-lg p-6 gap-3 items-center"
            style={{
              maxWidth: 460,
              backgroundColor: "rgba(16, 16, 19, 0.92)",
              borderWidth: 1,
              borderColor: "rgba(255, 255, 255, 0.16)",
            }}
          >
            <Text style={{ color: "#f4f4f5", fontSize: 15, fontWeight: "600" }}>
              {t("player.cannotPlay")}
            </Text>
            <Text style={{ color: "rgba(244,244,245,0.72)", fontSize: 13, textAlign: "center" }}>
              {playerError()}
            </Text>
            <View class="flex-row items-center gap-2 flex-wrap justify-center">
              {!playerPrepareFailure() || playerPrepareFailure()?.retryable ? (
                <Button
                  label={t("player.recoveryRetryButton")}
                  variant="default"
                  size="sm"
                  onPress={handleRetryFromError}
                />
              ) : null}
              {!playerPrepareFailure() && availableRoutes().length > 1 ? (
                <Button
                  label={t("player.recoverySwitchRouteButton")}
                  variant="secondary"
                  size="sm"
                  disabled={playerRouteSwitching()}
                  onPress={() => {
                    focusPlayerRoot();
                    void handleManualSwitchRouteFromError();
                  }}
                />
              ) : null}
              <Button label={t("player.backToDetails")} variant="secondary" size="sm" onPress={handleExitPlayer} />
            </View>
          </View>
        ) : null}
      </View>

      {/* Top OSD Bar */}
      {controls.mounted() ? (
        <View
          accessibilityElementsHidden={!controls.shown()}
          onFocusIn={() => setOsdFocus(true)}
          onFocusOut={() => setOsdFocus(false)}
          onMouseEnter={() => setPointerInOsd(true, "top")}
          onMouseLeave={() => setPointerInOsd(false, "top")}
          class="px-6 pt-4 pb-6 gap-4"
          style={{
            ...controls.style("top"),
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            backgroundImage:
              "linear-gradient(180deg, rgba(0,0,0,0.82) 0%, rgba(0,0,0,0.36) 65%, rgba(0,0,0,0) 100%)",
            flexDirection: "row",
            alignItems: "flex-start",
            justifyContent: "space-between",
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12, flex: 1 }}>
            <Button
              label={t("common.back")}
              icon="chevron-left"
              variant="secondary"
              size="sm"
              onPress={handleExitPlayer}
            />
            <View style={{ gap: 2, flex: 1 }}>
              <Text
                class="line-clamp-1"
                style={{ color: "#fafafa", fontSize: 16, fontWeight: "600" }}
              >
                {playerPlan()?.title ?? t("player.loadingTitle")}
              </Text>
              {(() => {
                const subline = [playerPlan()?.subtitle, activeChapter()?.name ?? ""]
                  .filter(Boolean)
                  .join("  ·  ");
                return subline ? (
                  <Text
                    class="line-clamp-1"
                    style={{ color: "rgba(244,244,245,0.68)", fontSize: 12 }}
                  >
                    {subline}
                  </Text>
                ) : null;
              })()}
            </View>
          </View>

          {/* Diagnostic Stats HUD (hidden by default, toggled via I key or monitor button) */}
          {playerStatsVisible() ? (
            <View
              class="rounded-md px-4 py-3 gap-1"
              style={{
                backgroundColor: "rgba(12, 12, 15, 0.82)",
                borderWidth: 1,
                borderColor: "rgba(255, 255, 255, 0.14)",
              }}
            >
              <Text class="text-white/75 text-xs">
                {t("player.statsHint")}
              </Text>
              <View class="gap-1 pb-1">
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-white text-xs font-semibold">
                    {rifeBackendUnavailable()
                      ? t("rife.backendUnavailableNotice")
                      : rifeTaskOverride()?.applied
                        ? t("rife.statsStatusDowngraded")
                        : playerBuffering() || (playerCacheDuration() > 0 && playerCacheDuration() < 2)
                          ? t("rife.statsStatusBuffering")
                          : t("rife.statsStatusNormal")}
                  </Text>
                  {rifeTaskOverride()?.applied ? (
                    <Button
                      label={t("rife.undoDowngrade")}
                      size="xs"
                      variant="secondary"
                      onPress={handleUndoRifeDowngrade}
                    />
                  ) : null}
                </View>
                <Text class="text-white/75 text-xs">
                  {t("rife.effectiveTierLabel", {
                    tier: formatRifeTierName(rifeEffectiveTier()),
                  })}
                </Text>
              </View>
              {outputStats() ? (
                <View class="gap-1">
                  <Text class="text-white text-xs font-semibold">{outputStats()?.output}</Text>
                  <Text class="text-white/80 text-xs">{outputStats()?.source}</Text>
                </View>
              ) : null}
              <Text class="text-white/90 text-xs tabular-nums">
                {(() => {
                  const stats = playerStats();
                  return [
                    stats ? formatResolutionTag(stats.width, stats.height) : "",
                    stats?.videoCodec ? stats.videoCodec.toUpperCase() : t("player.detecting"),
                    stats && stats.fps > 0 ? `${stats.fps.toFixed(3)} fps` : "",
                    stats?.hwdec && stats.hwdec !== "software"
                      ? t("player.hwdec", { mode: stats.hwdec })
                      : t("player.swdec"),
                    stats ? t("player.droppedFrames", { count: stats.droppedFrames }) : "",
                  ]
                    .filter(Boolean)
                    .join(" · ");
                })()}
              </Text>
              <Text class="text-white/75 text-xs tabular-nums">
                {(() => {
                  const stats = playerStats();
                  return [
                    t("player.bufferMetric", { size: formatCacheSizeMb(stats?.cacheBytes ?? 0) }),
                    stats?.audioCodec ? t("player.audioMetric", { codec: stats.audioCodec.toUpperCase() }) : "",
                    t("player.directOriginal"),
                  ]
                    .filter(Boolean)
                    .join(" · ");
                })()}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Non-blocking Skip Intro / Outro pill (bottom-right above OSD) */}
      {skipPrompt.mounted() ? (
        <View
          accessibilityElementsHidden={!skipPrompt.shown()}
          onMouseEnter={() => setPointerInOsd(true, "skip")}
          onMouseLeave={() => setPointerInOsd(false, "skip")}
          style={{
            ...skipPrompt.style("bottom"),
            position: "absolute",
            right: 28,
            bottom: playerOsdVisible() ? 128 : 32,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingLeft: 12,
            paddingRight: 8,
            paddingTop: 6,
            paddingBottom: 6,
            borderRadius: 99,
            backgroundColor: "rgba(18, 18, 20, 0.84)",
            borderWidth: 1,
            borderColor: "rgba(255, 255, 255, 0.16)",
          }}
        >
          <Button
            label={t("player.skipWithKey", { label: skipLabel() })}
            disabled={!skipPrompt.shown()}
            size="sm"
            variant="default"
            onPress={() => {
              const seg = activeSkipSeg();
              if (!seg) return;
              handleSeekAbsolute(seg.endSeconds);
              dismissSkipSegment(seg);
            }}
          />
          <Button
            label={t("player.ignore")}
            disabled={!skipPrompt.shown()}
            size="sm"
            variant="ghost"
            onPress={() => {
              const seg = activeSkipSeg();
              if (seg) dismissSkipSegment(seg);
            }}
          />
        </View>
      ) : null}

      {/* Non-blocking Next Episode Auto-Play Countdown Card */}
      {nextPrompt.mounted() ? (
        <View
          accessibilityElementsHidden={!nextPrompt.shown()}
          onMouseEnter={() => setPointerInOsd(true, "next")}
          onMouseLeave={() => setPointerInOsd(false, "next")}
          class="rounded-lg p-4 gap-3"
          style={{
            ...nextPrompt.style("bottom"),
            position: "absolute",
            right: 28,
            bottom: playerOsdVisible() ? 128 : 32,
            width: 312,
            backgroundColor: "rgba(18, 18, 20, 0.90)",
            borderWidth: 1,
            borderColor: "rgba(255, 255, 255, 0.16)",
          }}
        >
          <View class="gap-1">
            <Text class="text-white/75 text-xs tabular-nums">
              {t("player.nextEpisodeCountdown", { seconds: countdown() })}
            </Text>
            <Text
              class="line-clamp-1"
              style={{ color: "#fafafa", fontSize: 14, fontWeight: "600" }}
            >
              {nextTitle()}
            </Text>
          </View>
          <View style={{ flexDirection: "row", gap: 8 }}>
            <Button
              label={t("player.playNow")}
              disabled={!nextPrompt.shown()}
              size="sm"
              variant="default"
              onPress={() => void playNextEpisodeNow()}
            />
            <Button
              label={t("player.disableAutoPlay")}
              disabled={!nextPrompt.shown()}
              size="sm"
              variant="ghost"
              onPress={() => dismissNextEpisodeCountdown()}
            />
          </View>
        </View>
      ) : null}

      {/* Bottom OSD Controls */}
      {controls.mounted() ? (
        <View
          accessibilityElementsHidden={!controls.shown()}
          onFocusIn={() => setOsdFocus(true)}
          onFocusOut={() => setOsdFocus(false)}
          onMouseEnter={() => setPointerInOsd(true, "bottom")}
          onMouseLeave={() => setPointerInOsd(false, "bottom")}
          class="px-6 pt-6 pb-4 gap-3"
          style={{
            ...controls.style("bottom"),
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 0,
            backgroundImage:
              "linear-gradient(0deg, rgba(0,0,0,0.9) 0%, rgba(0,0,0,0.48) 65%, rgba(0,0,0,0) 100%)",
          }}
        >
          {/* Chapter Seek Bar */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            <Text class="tabular-nums" style={{ color: "#fafafa", fontSize: 12, minWidth: uiLayout.playerBuffer.timeMinWidth }}>
              {formatPlaybackClock(displayPos())}
            </Text>

            <View style={{ flex: 1, position: "relative", justifyContent: "center", height: 22 }}>
              <Slider
                value={[playerDuration() > 0 ? Math.min(playerDuration(), displayPos()) : 0]}
                min={0}
                max={playerDuration() > 0 ? playerDuration() : 100}
                step={1}
                accessibilityLabel={t("player.progressLabel")}
                onValueChange={(e) => {
                  const val = e.value[0];
                  if (typeof val === "number") {
                    playerScrubPreview.set(val);
                  }
                }}
                onValueCommit={(e) => {
                  const val = e.value[0];
                  if (typeof val === "number") {
                    handleSeekAbsolute(val);
                  }
                  playerScrubPreview.set(null);
                }}
              />

              {/* Buffer ahead segment rendered above slider track with pointerEvents none */}
              {bufferSegment().widthPercent > 0 ? (
                <View
                  class="bg-primary/45"
                  style={{
                    position: "absolute",
                    left: `${bufferSegment().startPercent}%`,
                    width: `${bufferSegment().widthPercent}%`,
                    marginLeft: uiLayout.playerBuffer.thumbClearance,
                    height: uiLayout.playerBuffer.trackHeight,
                    borderRadius: uiLayout.playerBuffer.trackRadius,
                    pointerEvents: "none",
                    ...scrubMotion.style,
                  }}
                />
              ) : null}

              {/* Chapter tick marks */}
              {(() => {
                const plan = playerPlan();
                const dur = playerDuration();
                if (!plan || dur <= 0) return null;
                return plan.chapters
                  .filter((ch) => ch.startSeconds > 2 && ch.startSeconds < dur - 2)
                  .map((ch) => (
                    <View
                      class="bg-foreground/55"
                      style={{
                        position: "absolute",
                        left: `${Math.min(99, Math.max(1, (ch.startSeconds / dur) * 100))}%`,
                        width: 2,
                        height: 8,
                        pointerEvents: "none",
                      }}
                    />
                  ));
              })()}
            </View>

            <Text
              class="tabular-nums"
              style={{
                color: "rgba(244,244,245,0.72)",
                fontSize: 12,
                minWidth: uiLayout.playerBuffer.timeMinWidth,
                textAlign: "right",
              }}
            >
              {formatPlaybackClock(playerDuration())}
            </Text>
          </View>

          {/* Main Transport & Popover Row */}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
            }}
          >
            {/* Left group: transport + volume */}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Button
                label="-10s"
                icon="rotate-ccw"
                variant="ghost"
                size="sm"
                onPress={() => handleSeekRelative(-10)}
              />
              <Button
                style={transition()}
                label={playerPaused() ? t("player.playLabel") : t("player.pauseLabel")}
                variant="default"
                size="sm"
                onPress={handleTogglePause}
              />
              <Button
                label="+10s"
                icon="forward"
                variant="ghost"
                size="sm"
                onPress={() => handleSeekRelative(10)}
              />

              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  marginLeft: 8,
                  width: 148,
                }}
              >
                <Button
                  label={playerMuted() ? t("player.unmute") : t("player.mute")}
                  icon={playerMuted() || playerVolume() === 0 ? "slash" : "audio-waveform"}
                  variant="ghost"
                  size="sm"
                  onPress={handleToggleMute}
                />
                <View style={{ flex: 1 }}>
                  <Slider
                    value={[playerMuted() ? 0 : Math.round(playerVolume())]}
                    min={0}
                    max={100}
                    step={2}
                    accessibilityLabel={t("player.volume")}
                    onValueChange={(e) => {
                      const v = e.value[0];
                      if (typeof v === "number") handleVolumeChange(v);
                    }}
                  />
                </View>
              </View>
            </View>

            {/* Right group: episodes, danmaku, routes, speed, tracks, shaders, stats HUD, fullscreen */}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              {playerCurrentItem()?.Type === "Episode" && Boolean(playerCurrentItem()?.SeriesId) ? (
                <Button
                  ref={(node) => {
                    popoverTriggerRefs.episodes = node as { focus: () => void } | null;
                  }}
                  label={t("player.episodes")}
                  icon="gallery-vertical-end"
                  variant={playerActivePopover() === "episodes" ? "secondary" : "ghost"}
                  size="sm"
                  onPress={() =>
                    setActivePlayerPopover(
                      playerActivePopover() === "episodes" ? null : "episodes",
                    )
                  }
                />
              ) : null}
              {danmakuSupported ? (
                <MotionPopover
                  open={playerActivePopover() === "danmaku"}
                  onOpenChange={(e) => setActivePlayerPopover(e.open ? "danmaku" : null)}
                  placement="top"
                  align="end"
                  offset={10}
                  trigger={
                    <Button
                      ref={(node) => {
                        popoverTriggerRefs.danmaku = node as { focus: () => void } | null;
                      }}
                      label={danmakuPrefs().enabled ? t("danmaku.label") : `${t("danmaku.label")} · ${t("danmaku.disabled")}`}
                      onPress={() => setActivePlayerPopover("danmaku")}
                      variant={playerActivePopover() === "danmaku" ? "secondary" : "ghost"}
                      size="sm"
                    />
                  }
                >
                  <DanmakuPopover
                    item={playerCurrentItem()}
                    sourceId={playerActiveSource()?.sourceId ?? null}
                    durationSeconds={playerDuration()}
                  />
                </MotionPopover>
              ) : null}
              {availableRoutes().length > 1 ? (
                <MotionPopover
                  open={playerActivePopover() === "routes"}
                  onPosition={sizePlayerMenu}
                  onOpenChange={(e) => setActivePlayerPopover(e.open ? "routes" : null)}
                  placement="top"
                  align="end"
                  offset={10}
                  trigger={
                    <Button
                      ref={(node) => {
                        popoverTriggerRefs.routes = node as { focus: () => void } | null;
                      }}
                      label={currentActiveRoute()?.name ?? t("routes.popoverTitle")}
                      onPress={() => setActivePlayerPopover("routes")}
                      variant={playerActivePopover() === "routes" ? "secondary" : "ghost"}
                      size="sm"
                      disabled={playerRouteSwitching()}
                    />
                  }
                >
                  <PopoverContent class="w-64 p-2">
                    <Scroll style={{ maxHeight: menuHeight() }} smoothWheel>
                      <View class="gap-1.5">
                        <View class="flex-row items-center justify-between px-1 pb-1">
                          <Text class="text-xs font-medium text-muted-foreground">
                            {t("routes.popoverTitle")}
                          </Text>
                          <Button
                            label={probingPlayerRoutes() ? t("routes.probing") : t("routes.probeAll")}
                            size="xs"
                            variant="ghost"
                            disabled={probingPlayerRoutes()}
                            onPress={() => void handleProbePlayerRoutes()}
                          />
                        </View>
                        {availableRoutes().map((route) => {
                          const srv = activeBaseServer();
                          const isCurrent = currentActiveRoute()?.id === route.id;
                          const metrics = srv ? getRouteMetrics(srv.id, route.id) : null;
                          const detail = metrics?.lastError
                            ? t("routes.unreachable")
                            : typeof metrics?.apiLatencyMs === "number"
                              ? `${metrics.apiLatencyMs}ms`
                              : t("routes.noLatency");
                          return (
                            <Button
                              label={`${route.name} · ${detail}`}
                              variant={isCurrent ? "secondary" : "ghost"}
                              size="sm"
                              onPress={() => void handleSwitchRoute(route.id)}
                            />
                          );
                        })}
                      </View>
                    </Scroll>
                  </PopoverContent>
                </MotionPopover>
              ) : null}
              <MotionPopover
                open={playerActivePopover() === "speed"}
                onOpenChange={(e) => setActivePlayerPopover(e.open ? "speed" : null)}
                placement="top"
                align="end"
                offset={10}
                trigger={
                  <Button
                    ref={(node) => {
                      popoverTriggerRefs.speed = node as { focus: () => void } | null;
                    }}
                    label={`${playerSpeed().toFixed(2).replace(/\.00$/, ".0")}×`}
                    onPress={() => setActivePlayerPopover("speed")}
                    variant={playerActivePopover() === "speed" ? "secondary" : "ghost"}
                    size="sm"
                  />
                }
              >
                <PopoverContent style={{ width: 164, padding: 8, gap: 4 }}>
                  <Text
                    class="text-muted-foreground font-semibold px-2 py-1"
                    style={{ fontSize: 11 }}
                  >
                    {t("player.speed")}
                  </Text>
                  {SPEED_PRESETS.map((rate) => (
                    <Button
                      label={`${rate}×`}
                      variant={Math.abs(playerSpeed() - rate) < 0.01 ? "secondary" : "ghost"}
                      size="sm"
                      onPress={() => handleSetSpeed(rate)}
                    />
                  ))}
                </PopoverContent>
              </MotionPopover>

              <MotionPopover
                open={playerActivePopover() === "tracks"}
                onPosition={sizePlayerMenu}
                onOpenChange={(e) => setActivePlayerPopover(e.open ? "tracks" : null)}
                placement="top"
                align="end"
                offset={10}
                trigger={
                  <Button
                    ref={(node) => {
                      popoverTriggerRefs.tracks = node as { focus: () => void } | null;
                    }}
                    label={t("player.tracks")}
                    icon="file-text"
                    onPress={() => setActivePlayerPopover("tracks")}
                    variant={playerActivePopover() === "tracks" ? "secondary" : "ghost"}
                    size="sm"
                  />
                }
              >
                <PopoverContent style={{ width: 300, padding: 10 }}>
                  <Scroll style={{ maxHeight: menuHeight() }} smoothWheel>
                    <View class="gap-2">
                      <Text
                        class="text-muted-foreground font-semibold px-2"
                        style={{ fontSize: 11 }}
                      >
                        {t("player.subtitleTracksInstant")}
                      </Text>
                      <Button
                        label={t("player.subtitlesOff")}
                        variant={playerSelectedSubId() === "no" ? "secondary" : "ghost"}
                        size="sm"
                        onPress={() => handleSelectSubtitle("no")}
                      />
                      {subItems().map((sub) => (
                        <Button
                          label={sub.badge ? `${sub.label} · ${sub.badge}` : sub.label}
                          variant={playerSelectedSubId() === sub.mpvId ? "secondary" : "ghost"}
                          size="sm"
                          onPress={() => handleSelectSubtitle(sub.mpvId)}
                        />
                      ))}

                      {audioItems().length > 0 ? <Separator /> : null}
                      {audioItems().length > 0 ? (
                        <Text
                          class="text-muted-foreground font-semibold px-2"
                          style={{ fontSize: 11 }}
                        >
                          {t("player.audioTracks")}
                        </Text>
                      ) : null}
                      {audioItems().map((aud) => (
                        <Button
                          label={aud.label}
                          variant={playerSelectedAudioId() === aud.mpvId ? "secondary" : "ghost"}
                          size="sm"
                          onPress={() => handleSelectAudio(aud.mpvId)}
                        />
                      ))}
                    </View>
                  </Scroll>
                </PopoverContent>
              </MotionPopover>

              {!isExternalMpv() ? (
                <MotionPopover
                  open={playerActivePopover() === "shaders"}
                  onPosition={sizePlayerMenu}
                  onOpenChange={(e) => setActivePlayerPopover(e.open ? "shaders" : null)}
                  placement="top"
                  align="end"
                  offset={10}
                  trigger={
                    <Button
                      ref={(node) => {
                        popoverTriggerRefs.shaders = node as { focus: () => void } | null;
                      }}
                      label={t("shaders.button")}
                      icon="settings-2"
                      onPress={() => setActivePlayerPopover("shaders")}
                      variant={
                        playerActivePopover() === "shaders" || activeShaderPreset().id !== "off"
                          ? "secondary"
                          : "ghost"
                      }
                      size="sm"
                    />
                  }
                >
                  <PopoverContent class="w-80 p-2.5">
                    <Scroll style={{ maxHeight: menuHeight() }} smoothWheel>
                      <View class="gap-2">
                        <View class="px-2 py-1 gap-0.5">
                          <Text class="text-muted-foreground font-semibold text-xs">
                            {t("shaders.popoverTitle")}
                          </Text>
                          <Text class="text-muted-foreground text-xs">
                            {activeShaderPreset().shaders.length > 0
                              ? formatShaderSummary(activeShaderPreset().shaders)
                              : t("shaders.currentOff")}
                          </Text>
                        </View>
                        <Separator />
                        <View class="gap-1">
                          {allShaderPresets()
                            .filter((p) => p.builtin)
                            .map((preset) => {
                              const label = preset.shortcut
                                ? `${shaderPresetDisplayName(preset)}  [${preset.shortcut}]`
                                : shaderPresetDisplayName(preset);
                              return (
                                <Button
                                  label={label}
                                  variant={activeShaderPreset().id === preset.id ? "secondary" : "ghost"}
                                  size="sm"
                                  onPress={() => handleSelectShaderPreset(preset)}
                                />
                              );
                            })}
                          {allShaderPresets().some((p) => !p.builtin) ? (
                            <View class="gap-1 pt-1">
                              <Separator />
                              <Text class="text-muted-foreground font-semibold text-xs px-2 py-1">
                                {t("shaders.customGroup")}
                              </Text>
                              {allShaderPresets()
                                .filter((p) => !p.builtin)
                                .map((preset) => {
                                  const label = preset.shortcut
                                    ? `${preset.name}  [${preset.shortcut}]`
                                    : preset.name;
                                  return (
                                    <Button
                                      label={label}
                                      variant={activeShaderPreset().id === preset.id ? "secondary" : "ghost"}
                                      size="sm"
                                      onPress={() => handleSelectShaderPreset(preset)}
                                    />
                                  );
                                })}
                            </View>
                          ) : null}
                        </View>
                      </View>
                    </Scroll>
                  </PopoverContent>
                </MotionPopover>
              ) : null}

              <Button
                label={t("player.stats")}
                icon="info"
                variant={playerStatsVisible() ? "secondary" : "ghost"}
                size="sm"
                onPress={() => {
                  playerStatsVisible.set(!playerStatsVisible());
                  focusPlayerRoot();
                  pokePlayerOsd();
                }}
              />

              <Button
                label={isFullscreen() ? t("player.exitFullscreen") : t("player.fullscreen")}
                icon="frame"
                variant="ghost"
                size="sm"
                onPress={handleToggleFullscreen}
              />
            </View>
          </View>
        </View>
      ) : null}

      {/* Right-docked Episode Selector Sidebar */}
      <EpisodeSidebar
        open={() => playerActivePopover() === "episodes"}
        currentItem={playerCurrentItem}
        episodes={playerSeriesEpisodes}
        loading={playerSeriesEpisodesLoading}
        serverUrl={() => activeBaseServer()?.url ?? null}
        serverKind={() => activeBaseServer()?.kind}
        onSelectEpisode={(ep) => {
          void playEpisodeFromList(ep);
          focusPlayerRoot();
        }}
        onClose={() => {
          setActivePlayerPopover(null);
          restorePopoverFocus("episodes");
        }}
      />
    </View>
  );
}
