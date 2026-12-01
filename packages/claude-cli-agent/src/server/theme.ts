import { transcriptSlot } from "@kintsugi/cli-agent/server";
import { themeAppearance, type KintsugiTheme } from "@kintsugi/shared/theme";

export const claudeThemeName = "kintsugi";

// Claude's own diff and selection backgrounds; the palette has no role for them.
const pinnedBackgrounds = {
  dark: {
    selectionBg: "rgb(38,79,120)",
    diffAdded: "rgb(34,92,43)",
    diffAddedDimmed: "rgb(71,88,74)",
    diffAddedWord: "rgb(56,166,96)",
    diffRemoved: "rgb(122,41,54)",
    diffRemovedDimmed: "rgb(105,72,77)",
    diffRemovedWord: "rgb(179,89,107)",
  },
  light: {
    selectionBg: "rgb(180,213,255)",
    diffAdded: "rgb(105,219,124)",
    diffAddedDimmed: "rgb(199,225,203)",
    diffAddedWord: "rgb(47,157,68)",
    diffRemoved: "rgb(255,168,180)",
    diffRemovedDimmed: "rgb(253,210,216)",
    diffRemovedWord: "rgb(209,69,75)",
  },
};

const slot = (index: number) => `ansi256(${index})`;

/**
 * Claude's markdown ignores overrides and reads the base theme, whose inline code
 * is bright blue: Kintsugi's accent. Kintsugi's palette assigns the same roles in
 * every theme, so dark-ansi also suits light themes; only pinned backgrounds differ.
 */
export function claudeKintsugiTheme(theme: KintsugiTheme) {
  const { muted, surface, text } = transcriptSlot;
  const appearance = themeAppearance(theme);
  // ANSI black becomes a readable dark foreground on light themes. It is not a
  // usable transcript surface behind Claude's own dark text.
  const messageSurface = appearance === "light" ? "rgb(237,240,244)" : slot(surface);
  const shimmerText = appearance === "light" ? "rgb(42,49,58)" : slot(text);
  return {
    name: "Kintsugi",
    base: "dark-ansi",
    overrides: {
      subtle: slot(muted),
      inactive: slot(muted),
      inactiveShimmer: shimmerText,
      promptBorder: slot(muted),
      promptBorderShimmer: shimmerText,
      rate_limit_empty: slot(muted),
      userMessageBackground: messageSurface,
      memoryBackgroundColor: messageSurface,
      composerSidebarBackground: messageSurface,
      ...pinnedBackgrounds[appearance],
    },
  };
}
