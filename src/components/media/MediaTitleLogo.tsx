import { Image, signal, Text, View } from "nsh";
import { mediaLayout } from "../../theme/media";

export interface MediaTitleLogoProps {
  logoUrl: string | null;
  title: string;
  subtitle?: string;
  originalTitle?: string;
  variant: "hero" | "detail";
}

export function MediaTitleLogo(props: MediaTitleLogoProps) {
  const failedUrl = signal<string | null>(null);
  const logo = mediaLayout.logo;
  const isHero = props.variant === "hero";
  const activeLogoUrl = () =>
    props.logoUrl && failedUrl() !== props.logoUrl ? props.logoUrl : null;

  return (
    <View style={{ gap: logo.subtitleGap }}>
      {activeLogoUrl() ? (
        <View style={{ gap: logo.subtitleGap }}>
          <Image
            src={activeLogoUrl()!}
            accessibilityLabel={props.title}
            class="object-contain"
            style={{
              width: isHero ? logo.heroWidth : logo.detailWidth,
              height: isHero ? logo.heroHeight : logo.detailHeight,
              objectPosition: "left bottom",
            }}
            onError={() => failedUrl.set(props.logoUrl)}
          />
          {isHero && props.subtitle ? (
            <Text
              class="text-foreground/85 font-medium line-clamp-1"
              style={{ fontSize: logo.heroSubtitle }}
            >
              {props.subtitle}
            </Text>
          ) : null}
        </View>
      ) : isHero ? (
        <Text
          class="text-foreground font-semibold"
          style={{ fontSize: logo.heroTitle, lineHeight: logo.heroTitleLineHeight }}
        >
          {props.title}
        </Text>
      ) : (
        <View
          style={{
            flexDirection: "row",
            alignItems: "baseline",
            gap: logo.titleGap,
            flexWrap: "wrap",
          }}
        >
          <Text class="text-foreground font-semibold" style={{ fontSize: logo.detailTitle }}>
            {props.title}
          </Text>
          {props.originalTitle ? (
            <Text class="text-foreground/65" style={{ fontSize: logo.detailOriginalTitle }}>
              {props.originalTitle}
            </Text>
          ) : null}
        </View>
      )}
    </View>
  );
}
