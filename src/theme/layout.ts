export const uiLayout = {
  heroBanner: {
    minHeight: 580,
    viewportRatio: 0.62,
    scrollPauseRatio: 0.5,
  },
  skeleton: {
    shelfTitleWidth: 160,
    shelfTitleHeight: 20,
    captionPrimaryHeight: 14,
    captionSecondaryHeight: 12,
    captionPrimaryRatio: 0.78,
    captionSecondaryRatio: 0.48,
    heroMetaWidth: 240,
    heroMetaHeight: 14,
    heroTitleWidth: 360,
    heroTitleHeight: 42,
    heroOverviewWidth: 520,
    heroOverviewHeight: 16,
    heroButtonPrimaryWidth: 132,
    heroButtonSecondaryWidth: 108,
    heroButtonHeight: 36,
    detailPosterWidth: 176,
    detailPosterHeight: 264,
    detailOverviewWidth: 640,
    detailOverviewShortWidth: 460,
    detailTrackHeight: 34,
    gridHeaderReserve: 220,
    gridRowCaptionHeight: 44,
    gridMaxCount: 24,
    gridMinRows: 2,
  },
  settingsPage: {
    sidebarWidth: 230,
    primaryColWidth: 160,
    primaryColNarrowWidth: 136,
    secondaryColWidth: 224,
    secondaryColNarrowWidth: 184,
    contentMaxWidth: 840,
    inspectorWidth: 380,
    narrowBreakpoint: 860,
    swatchDotSize: 14,
    fontListMaxHeight: 200,
    fontListItemHeight: 28,
  },
  settingsModal: {
    maxWidth: 880,
    maxHeightRatio: 0.85,
    minHeight: 520,
    maxHeight: 640,
    verticalMargin: 32,
    sidebarWidth: 184,
    padding: 24,
  },
  serverMenu: {
    width: 260,
    maxListHeight: 280,
    triggerMaxWidth: 180,
    offset: 8,
  },
  homeManagePopover: {
    width: 280,
    maxListHeight: 320,
    offset: 8,
  },
  diagnosticsLevelColor: {
    error: "#ef4444",
    warn: "#d99b16",
    recovered: "#10b981",
    info: "#92929e",
  },
  scrollThreshold: 24,
  emptyState: {
    gap: 6,
    titleSize: 15,
    hintSize: 13,
    homeGap: 8,
    homeTitleSize: 22,
  },
  heroScrim: {
    homeBg:
      "linear-gradient(to right, rgba(0,0,0,0.55) 0%, rgba(0,0,0,0.2) 55%, rgba(0,0,0,0) 100%)",
    detailBg:
      "linear-gradient(to right, rgba(0,0,0,0.58) 0%, rgba(0,0,0,0.22) 60%, rgba(0,0,0,0) 100%)",
    mask:
      "linear-gradient(to bottom, rgba(0,0,0,1) 0%, rgba(0,0,0,0.8) 65%, rgba(0,0,0,0) 100%)",
    rowGap: 24,
    contentMaxWidth: 680,
    metaSize: 13,
    overviewSize: 14,
    overviewLineHeight: 22,
  },
  detail: {
    heroRowGap: 28,
    posterWidth: 176,
    posterHeight: 264,
    metaSize: 13,
    overviewSize: 13.5,
    overviewLineHeight: 22,
    overviewMaxWidth: 820,
    actionsGap: 10,
    actionsMarginTop: 6,
    versionsGap: 8,
    versionsMaxWidth: 960,
    episodeHeight: 150,
    episodeProgressInset: 10,
    episodeProgressHeight: 3,
    episodeProgressRadius: 99,
    episodeProgressTrack: "rgba(255,255,255,0.25)",
    episodeProgressFill: "#f4f4f5",
    episodeTitleSize: 13,
    castGap: 8,
    castHeight: 186,
    castFallbackPadding: 10,
    castFallbackSize: 20,
    castMetaGap: 2,
    castNameSize: 13,
    castRoleSize: 11,
    infoRowGap: 2,
    infoLabelSize: 11,
    infoValueSize: 12.5,
  },
  music: {
    miniDock: {
      bottom: 18,
      insetX: 72,
      maxWidth: 960,
      height: 84,
      coverSize: 52,
      timeMinWidth: 48,
      volumeWidth: 96,
      playButtonSize: 40,
      playButtonRadius: 999,
    },
    nowPlaying: {
      coverSize: 420,
      coverRadius: 12,
      leftWidth: 420,
      maxContentWidth: 1180,
      columnGap: 64,
      rightPaddingX: 32,
      lyricAnchorRatio: 0.4,
      lyricFadeEdge: 64,
      playButtonSize: 60,
      playButtonRadius: 999,
      timeMinWidth: 52,
      progressWidth: 420,
    },
    playlistDialog: {
      maxWidth: 460,
      maxListHeight: 280,
    },
    screen: {
      gutter: 32,
      gap: 16,
      gridGap: 16,
      cardMinWidth: 152,
      contentBottom: 32,
      dockClearance: 132,
      detailCoverSize: 240,
      detailBackdropMask:
        "linear-gradient(to bottom, rgba(0,0,0,1) 0%, rgba(0,0,0,1) 46%, rgba(0,0,0,0) 86%, rgba(0,0,0,0) 100%)",
      searchWidth: 224,
      sortWidth: 144,
      serverMenuWidth: 260,
      serverMenuMaxListHeight: 260,
      popoverOffset: 8,
    },
  },
  playerBuffer: {
    trackHeight: 6,
    trackRadius: 99,
    thumbClearance: 8,
    trackBg: "rgba(255,255,255,0.16)",
    bufferBg: "rgba(255,255,255,0.44)",
    timeMinWidth: 58,
  },
} as const;

const pageScrollListeners = new Set<() => void>();

export function subscribePageScroll(listener: () => void): () => void {
  pageScrollListeners.add(listener);
  return () => {
    pageScrollListeners.delete(listener);
  };
}

export function notifyPageScroll(): void {
  for (const listener of pageScrollListeners) listener();
}

export function heroBannerHeight(viewportHeight: number): number {
  return Math.max(
    uiLayout.heroBanner.minHeight,
    Math.round(viewportHeight * uiLayout.heroBanner.viewportRatio),
  );
}
