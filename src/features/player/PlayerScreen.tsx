import { overlayMotion, reducedMotion } from "../../theme/motion";
import { MotionPopover } from "../../components/MotionPopover";
import {
  computed,
  effect,
  signal,
  Text,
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
} from "nsh-shadcn";
import { MpvSurface } from "./MpvSurface";
import {
  playbackAutoSkipIntro,
  playbackHwdec,
  playbackMpvConfigDir,
  playbackSubFontsDir,
} from "./preferences";
import {
  activeVisibleSkipSegment,
  applyMpvState,
  applyMpvTracks,
  dismissNextEpisodeCountdown,
  dismissSkipSegment,
  findActiveChapter,
  formatCacheSizeMb,
  formatMpvKeyName,
  formatPlaybackClock,
  formatResolutionTag,
  playerActivePopover,
  playerBuffering,
  playerBufferPercent,
  playerCacheDuration,
  playerDuration,
  playerError,
  playerLoading,
  playerMuted,
  playerNextCountdown,
  playerNextEpisode,
  playerOsdVisible,
  playerPaused,
  playbackDiagnosticId,
  playerPlan,
  playerPosition,
  playerScrubPreview,
  notePlayerSeek,
  playerSelectedAudioId,
  playerSelectedSubId,
  playerSpeed,
  playerStats,
  playerStatsVisible,
  playerTracks,
  playerVolume,
  playNextEpisodeNow,
  pokePlayerOsd,
  reportDiscretePlayerEvent,
  resolvePlayerShortcut,
  setActivePlayerPopover,
  setPointerInOsd,
  setOsdFocus,
  skipSegmentKey,
  SPEED_PRESETS,
} from "./store";

export interface PlayerScreenProps {
  onExit: () => void;
}

export function PlayerScreen(props: PlayerScreenProps) {
  let rootRef: { focus: () => void } | null = null;
  let surfaceRef: NativeComponentRef | null = null;
  let lastLoadedUrl: string | null = null;
  let lastAutoSkippedKey: string | null = null;

  function focusPlayerRoot() {
    rootRef?.focus();
  }

  const isFullscreen = signal<boolean>(false);

  const win = (() => {
    try {
      return currentWindow();
    } catch {
      return null;
    }
  })();

  function dispatchLoad() {
    const plan = playerPlan();
    if (!plan || !surfaceRef) return;
    if (lastLoadedUrl === plan.streamUrl) return;
    lastLoadedUrl = plan.streamUrl;

    surfaceRef.command("load", {
      diagnosticId: playbackDiagnosticId(),
      url: plan.streamUrl,
      headers: plan.headers,
      startSeconds: plan.startSeconds,
      audioTrack: plan.initialAudioMpvId,
      subtitleTrack: plan.initialSubtitleMpvId,
      externalSubtitles: plan.externalSubtitles.map((s) => ({
        url: s.url,
        title: s.title,
        lang: s.lang,
        select: s.select,
      })),
      paused: false,
    });
  }

  effect(() => {
    const plan = playerPlan();
    if (plan) {
      dispatchLoad();
    }
  });

  function sendCommand(name: string, args: Record<string, unknown> = {}) {
    surfaceRef?.command(name, args);
  }

  function handleTogglePause() {
    pokePlayerOsd();
    const nextPaused = !playerPaused();
    playerPaused.set(nextPaused);
    sendCommand("setPaused", { paused: nextPaused });
    reportDiscretePlayerEvent(nextPaused ? "Pause" : "Unpause");
  }

  function handleSeekAbsolute(seconds: number) {
    const dur = playerDuration();
    const clamped = Math.max(0, dur > 0 ? Math.min(dur, seconds) : seconds);
    playerPosition.set(clamped);
    notePlayerSeek();
    sendCommand("seek", { seconds: clamped });
    reportDiscretePlayerEvent("TimeUpdate");
    pokePlayerOsd();
  }

  function handleSeekRelative(delta: number) {
    const next = Math.max(0, playerPosition() + delta);
    const dur = playerDuration();
    playerPosition.set(dur > 0 ? Math.min(dur, next) : next);
    notePlayerSeek();
    sendCommand("seekRelative", { seconds: delta });
    reportDiscretePlayerEvent("TimeUpdate");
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
    pokePlayerOsd();
  }

  function handleSetSpeed(speed: number) {
    playerSpeed.set(speed);
    sendCommand("setSpeed", { speed });
    setActivePlayerPopover(null);
  }

  function handleSelectAudio(mpvId: number) {
    playerSelectedAudioId.set(mpvId);
    sendCommand("setAudioTrack", { id: mpvId });
    reportDiscretePlayerEvent("AudioTrackChange");
    setActivePlayerPopover(null);
  }

  function handleSelectSubtitle(mpvId: string) {
    playerSelectedSubId.set(mpvId);
    sendCommand("setSubtitleTrack", { id: mpvId });
    reportDiscretePlayerEvent("SubtitleTrackChange");
    setActivePlayerPopover(null);
  }

  function handleToggleFullscreen() {
    const next = !isFullscreen();
    isFullscreen.set(next);
    win?.setMode(next ? "fullScreen" : "normal");
    pokePlayerOsd();
  }

  function handleExitPlayer() {
    if (isFullscreen()) {
      isFullscreen.set(false);
      win?.setMode("normal");
    }
    sendCommand("stop");
    props.onExit();
  }

  function handleKeyDown(e: KeyEvent) {
    const hasModifier = Boolean(
      e.modifiers.control || e.modifiers.alt || e.modifiers.platform,
    );
    const action = hasModifier ? null : resolvePlayerShortcut(e.key);
    if (!action) {
      if (playbackMpvConfigDir().trim()) {
        const mpvKey = formatMpvKeyName(e);
        if (mpvKey) {
          sendCommand("keypress", { key: mpvKey });
        }
      }
      return;
    }
    switch (action.type) {
      case "togglePause":
        handleTogglePause();
        break;
      case "seekRelative":
        handleSeekRelative(action.seconds);
        break;
      case "volumeDelta":
        handleVolumeChange(playerVolume() + action.delta);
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
        if (playerActivePopover() !== null || playerNextCountdown() !== null) break;
        const seg = activeSkipSeg();
        if (seg) {
          handleSeekAbsolute(seg.endSeconds);
          dismissSkipSegment(seg);
        }
        break;
      }
      case "escape":
        if (playerActivePopover() !== null) {
          setActivePlayerPopover(null);
        } else if (isFullscreen()) {
          handleToggleFullscreen();
        } else {
          handleExitPlayer();
        }
        break;
    }
  }

  const controls = overlayMotion(playerOsdVisible);
  const displayPos = computed(() => playerScrubPreview() ?? playerPosition());
  const activeSkipSeg = computed(() => playerScrubPreview() === null ? activeVisibleSkipSegment(playerPosition()) : null);

  const skipPrompt = overlayMotion(() => !!activeSkipSeg() && playerNextCountdown() === null);
  const nextPrompt = overlayMotion(() => playerNextCountdown() !== null && !!playerNextEpisode());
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
    const liveAudio = liveTracks.filter((t) => t.type === "audio");
    if (liveAudio.length > 0) {
      return liveAudio.map((t) => ({
        mpvId: t.id,
        label:
          [t.title, t.lang?.toUpperCase(), t.codec?.toUpperCase()]
            .filter(Boolean)
            .join(" · ") || `音轨 ${t.id}`,
      }));
    }
    return (playerPlan()?.audioTracks ?? []).map((t) => ({
      mpvId: t.mpvId,
      label: t.label,
    }));
  });

  const subItems = computed(() => {
    const liveTracks = playerTracks();
    const liveSub = liveTracks.filter((t) => t.type === "sub");
    if (liveSub.length > 0) {
      return liveSub.map((t) => ({
        mpvId: String(t.id),
        label:
          [t.title, t.lang?.toUpperCase(), t.codec?.toUpperCase()]
            .filter(Boolean)
            .join(" · ") || `字幕 ${t.id}`,
        badge: t.external ? "外挂" : "",
      }));
    }
    return (playerPlan()?.subtitleTracks ?? [])
      .filter((t) => t.mpvId !== null)
      .map((t) => ({
        mpvId: String(t.mpvId),
        label: t.label,
        badge: t.isExternal ? "外挂" : "",
      }));
  });

  const bufferRatio = computed(() => {
    const dur = playerDuration();
    return dur > 0
      ? Math.min(1, Math.max(0, (displayPos() + playerCacheDuration()) / dur))
      : 0;
  });

  return (
    <View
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
      onMouseMove={() => pokePlayerOsd()}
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
        subFontsDir={playbackSubFontsDir()}
        mpvConfigDir={playbackMpvConfigDir()}
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
        }}
        onReady={() => {
          focusPlayerRoot();
          dispatchLoad();
        }}
        onState={(ev) => applyMpvState(ev)}
        onTracks={(ev) => applyMpvTracks(ev.tracks)}
        onStats={(ev) => playerStats.set(ev)}
        onError={(ev) => playerError.set(ev.message)}
      />

      {/* Clickable center stage for play/pause toggle */}
      <View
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
        {playerLoading() || playerBuffering() ? (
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
              {playerLoading()
                ? "正在连接直连视频流…"
                : playerBufferPercent() > 0 && playerBufferPercent() < 100
                  ? `缓冲中 ${playerBufferPercent()}%`
                  : "正在缓冲…"}
            </Text>
          </View>
        ) : null}

        {playerError() ? (
          <View
            style={{
              maxWidth: 460,
              padding: 20,
              borderRadius: 12,
              backgroundColor: "rgba(16, 16, 19, 0.92)",
              borderWidth: 1,
              borderColor: "rgba(255, 255, 255, 0.16)",
              gap: 12,
              alignItems: "center",
            }}
          >
            <Text style={{ color: "#f4f4f5", fontSize: 15, fontWeight: "600" }}>
              无法播放此影片
            </Text>
            <Text style={{ color: "rgba(244,244,245,0.72)", fontSize: 13, textAlign: "center" }}>
              {playerError()}
            </Text>
            <Button label="返回详情页" variant="secondary" size="sm" onPress={handleExitPlayer} />
          </View>
        ) : null}
      </View>

      {/* Top OSD Bar */}
      {controls.mounted() ? (
        <View
          accessibilityElementsHidden={!controls.shown()}
          onFocusIn={() => setOsdFocus(true)}
          onFocusOut={() => setOsdFocus(false)}
          onMouseEnter={() => setPointerInOsd(true)}
          onMouseLeave={() => setPointerInOsd(false)}
          style={{
            ...controls.style("top"),
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            paddingTop: 18,
            paddingBottom: 24,
            paddingLeft: 24,
            paddingRight: 24,
            backgroundImage:
              "linear-gradient(180deg, rgba(0,0,0,0.82) 0%, rgba(0,0,0,0.36) 65%, rgba(0,0,0,0) 100%)",
            flexDirection: "row",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: 16,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12, flex: 1 }}>
            <Button
              label="返回"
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
                {playerPlan()?.title ?? "正在加载影片"}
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
              style={{
                paddingTop: 10,
                paddingBottom: 10,
                paddingLeft: 14,
                paddingRight: 14,
                borderRadius: 8,
                backgroundColor: "rgba(12, 12, 15, 0.82)",
                borderWidth: 1,
                borderColor: "rgba(255, 255, 255, 0.14)",
                gap: 4,
              }}
            >
              <Text style={{ color: "rgba(244,244,245,0.55)", fontSize: 10.5 }}>
                播放统计信息（按 I 切换）
              </Text>
              <Text style={{ color: "#e4e4e7", fontSize: 11.5 }}>
                {(() => {
                  const stats = playerStats();
                  return [
                    stats ? formatResolutionTag(stats.width, stats.height) : "",
                    stats?.videoCodec ? stats.videoCodec.toUpperCase() : "检测中",
                    stats && stats.fps > 0 ? `${stats.fps.toFixed(3)} fps` : "",
                    stats?.hwdec && stats.hwdec !== "software"
                      ? `硬件解码 (${stats.hwdec})`
                      : "软件解码",
                    stats ? `${stats.droppedFrames} 丢帧` : "",
                  ]
                    .filter(Boolean)
                    .join(" · ");
                })()}
              </Text>
              <Text style={{ color: "rgba(244,244,245,0.72)", fontSize: 11.5 }}>
                {(() => {
                  const stats = playerStats();
                  return [
                    `缓冲: ${formatCacheSizeMb(stats?.cacheBytes ?? 0)}`,
                    stats?.audioCodec ? `音轨: ${stats.audioCodec.toUpperCase()}` : "",
                    "原画直连",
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
          onMouseEnter={() => setPointerInOsd(true)}
          onMouseLeave={() => setPointerInOsd(false)}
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
            label={`${skipLabel()}（Enter）`}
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
            label="忽略"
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
          onMouseEnter={() => setPointerInOsd(true)}
          onMouseLeave={() => setPointerInOsd(false)}
          style={{
            ...nextPrompt.style("bottom"),
            position: "absolute",
            right: 28,
            bottom: playerOsdVisible() ? 128 : 32,
            width: 312,
            padding: 14,
            borderRadius: 10,
            backgroundColor: "rgba(18, 18, 20, 0.90)",
            borderWidth: 1,
            borderColor: "rgba(255, 255, 255, 0.16)",
            gap: 10,
          }}
        >
          <View style={{ gap: 3 }}>
            <Text style={{ color: "rgba(244,244,245,0.68)", fontSize: 11.5 }}>
              即将播放下一集 · {countdown()} 秒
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
              label="立即播放"
              disabled={!nextPrompt.shown()}
              size="sm"
              variant="default"
              onPress={() => void playNextEpisodeNow()}
            />
            <Button
              label="本集不连播"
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
          onMouseEnter={() => setPointerInOsd(true)}
          onMouseLeave={() => setPointerInOsd(false)}
          style={{
            ...controls.style("bottom"),
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 0,
            paddingTop: 26,
            paddingBottom: 18,
            paddingLeft: 24,
            paddingRight: 24,
            backgroundImage:
              "linear-gradient(0deg, rgba(0,0,0,0.9) 0%, rgba(0,0,0,0.48) 65%, rgba(0,0,0,0) 100%)",
            gap: 12,
          }}
        >
          {/* Chapter Seek Bar */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            <Text style={{ color: "#fafafa", fontSize: 12, minWidth: 56 }}>
              {formatPlaybackClock(displayPos())}
            </Text>

            <View style={{ flex: 1, position: "relative", justifyContent: "center", height: 22 }}>
              {/* Buffer indicator track */}
              {bufferRatio() > 0 ? (
                <View
                  style={{
                    position: "absolute",
                    left: 0,
                    width: `${Math.round(bufferRatio() * 100)}%`,
                    height: 4,
                    borderRadius: 99,
                    backgroundColor: "rgba(255,255,255,0.24)",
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
                      style={{
                        position: "absolute",
                        left: `${Math.min(99, Math.max(1, (ch.startSeconds / dur) * 100))}%`,
                        width: 2,
                        height: 8,
                        backgroundColor: "rgba(255,255,255,0.55)",
                      }}
                    />
                  ));
              })()}

              <Slider
                value={[playerDuration() > 0 ? Math.min(playerDuration(), displayPos()) : 0]}
                min={0}
                max={playerDuration() > 0 ? playerDuration() : 100}
                step={1}
                accessibilityLabel="播放进度"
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
            </View>

            <Text
              style={{
                color: "rgba(244,244,245,0.72)",
                fontSize: 12,
                minWidth: 56,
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
                label={playerPaused() ? "▶ 播放" : "❚❚ 暂停"}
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
                  label={playerMuted() ? "取消静音" : "静音"}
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
                    accessibilityLabel="音量"
                    onValueChange={(e) => {
                      const v = e.value[0];
                      if (typeof v === "number") handleVolumeChange(v);
                    }}
                  />
                </View>
              </View>
            </View>

            {/* Right group: speed, tracks, stats HUD, fullscreen */}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <MotionPopover
                open={playerActivePopover() === "speed"}
                onOpenChange={(e) => setActivePlayerPopover(e.open ? "speed" : null)}
                placement="top"
                align="end"
                offset={10}
                trigger={
                  <Button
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
                    播放倍速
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
                onOpenChange={(e) => setActivePlayerPopover(e.open ? "tracks" : null)}
                placement="top"
                align="end"
                offset={10}
                trigger={
                  <Button
                    label="音轨与字幕"
                    icon="file-text"
                    onPress={() => setActivePlayerPopover("tracks")}
                    variant={playerActivePopover() === "tracks" ? "secondary" : "ghost"}
                    size="sm"
                  />
                }
              >
                <PopoverContent style={{ width: 300, maxHeight: 380, padding: 10, gap: 8 }}>
                  <Text
                    class="text-muted-foreground font-semibold px-2"
                    style={{ fontSize: 11 }}
                  >
                    字幕轨道（即时切换）
                  </Text>
                  <Button
                    label="关闭字幕"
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
                      音频轨道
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
                </PopoverContent>
              </MotionPopover>

              <Button
                label="统计信息"
                icon="info"
                variant={playerStatsVisible() ? "secondary" : "ghost"}
                size="sm"
                onPress={() => {
                  playerStatsVisible.set(!playerStatsVisible());
                  pokePlayerOsd();
                }}
              />

              <Button
                label={isFullscreen() ? "退出全屏" : "全屏"}
                icon="frame"
                variant="ghost"
                size="sm"
                onPress={handleToggleFullscreen}
              />
            </View>
          </View>
        </View>
      ) : null}
    </View>
  );
}
