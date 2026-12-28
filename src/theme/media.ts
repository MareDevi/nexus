export const mediaLayout = {
  gutter: 32,
  gap: 20,
  headingGap: 14,
  actionGap: 4,
  fade: 40,
  heading: 16,
  poster: {
    portrait: 180,
    landscape: 288,
    library: 280,
    episode: 268,
    person: 132,
    gap: 9,
    captionGap: 2,
    fallbackInset: 14,
    title: 13,
    caption: 11,
  },
  progress: {
    inset: 10,
    height: 3,
    radius: 99,
    track: "rgba(255,255,255,0.25)",
    fill: "#f4f4f5",
  },
  collectionChip: {
    width: 152,
    height: 54,
    gap: 10,
    insetX: 12,
    insetY: 8,
    title: 13,
    inactiveOpacity: 0.68,
    activeOpacity: 0.96,
    scrim: "linear-gradient(180deg, rgba(0,0,0,0.28) 0%, rgba(0,0,0,0.78) 100%)",
    activeScrim: "linear-gradient(180deg, rgba(0,0,0,0.14) 0%, rgba(0,0,0,0.62) 100%)",
  },
  logo: {
    heroWidth: 420,
    heroHeight: 112,
    detailWidth: 360,
    detailHeight: 96,
    heroTitle: 46,
    heroTitleLineHeight: 50,
    heroSubtitle: 15,
    detailTitle: 36,
    detailOriginalTitle: 17,
    titleGap: 12,
    subtitleGap: 6,
  },
} as const;

export function visibleCards(width: number, cardWidth: number): number {
  const { gap, gutter } = mediaLayout;
  return Math.max(1, Math.floor((width - 2 * gutter + gap) / (cardWidth + gap)));
}

export function gridCardWidth(width: number): number {
  const { gap, gutter, poster } = mediaLayout;
  const columns = visibleCards(width, poster.portrait);
  return Math.max(0, Math.floor((width - 2 * gutter - (columns - 1) * gap - 1) / columns));
}

export function posterHeight(width: number, landscape = false): number {
  return Math.round(width * (landscape ? 9 / 16 : 3 / 2));
}
