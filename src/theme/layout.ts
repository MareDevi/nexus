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
    contentMaxWidth: 760,
    inspectorWidth: 380,
    narrowBreakpoint: 860,
    swatchDotSize: 14,
    fontListMaxHeight: 200,
    fontListLimit: 40,
  },
  settingsModal: {
    maxWidth: 880,
    maxHeightRatio: 0.85,
    minHeight: 520,
    maxHeight: 640,
    verticalMargin: 32,
    sidebarWidth: 184,
    padding: 20,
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
