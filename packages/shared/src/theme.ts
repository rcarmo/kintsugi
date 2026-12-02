import { Type } from "typebox";
import { Value } from "typebox/value";

/** App-wide Themes shared across open pages. design-system.css defines each one as a [data-theme] rule. */
export const kintsugiThemes = [
  { id: "cappuccino", label: "Cappuccino", appearance: "dark", background: "#2b2018" },
  { id: "crema", label: "Crema", appearance: "light", background: "#f3ebe1" },
  { id: "daylight", label: "Daylight", appearance: "light", background: "#f3f5f9" },
  { id: "porcelain", label: "Porcelain", appearance: "light", background: "#e9e4d8" },
  { id: "midnight", label: "GitHub Dark", appearance: "dark", background: "#0d1117" },
  { id: "github-light", label: "GitHub Light", appearance: "light", background: "#f6f8fa" },
  { id: "vscode-dark-modern", label: "VS Code Dark Modern", appearance: "dark", background: "#1f1f1f" },
  { id: "vscode-light-modern", label: "VS Code Light Modern", appearance: "light", background: "#f8f8f8" },
  { id: "graphite", label: "Graphite", appearance: "dark", background: "#202326" },
  { id: "paper", label: "Paper", appearance: "light", background: "#efeee8" },
  { id: "oled", label: "OLED Night", appearance: "dark", background: "#000000" },
  { id: "accessible-dark", label: "Accessible Dark", appearance: "dark", background: "#080b0d" },
  { id: "accessible-light", label: "Accessible Light", appearance: "light", background: "#f3f5f6" },
  { id: "nord", label: "Nord", appearance: "dark", background: "#2e3440" },
  { id: "nord-light", label: "Nord Light", appearance: "light", background: "#e7e8ea" },
  { id: "tokyo-night", label: "Tokyo Night", appearance: "dark", background: "#1a1b26" },
  { id: "tokyo-night-light", label: "Tokyo Night Light", appearance: "light", background: "#d6d8df" },
  { id: "catppuccin-mocha", label: "Catppuccin Mocha", appearance: "dark", background: "#1e1e2e" },
  { id: "catppuccin-latte", label: "Catppuccin Latte", appearance: "light", background: "#e6e9ef" },
  { id: "dracula", label: "Dracula", appearance: "dark", background: "#282a36" },
  { id: "alucard", label: "Alucard", appearance: "light", background: "#f7f2de" },
  { id: "gruvbox", label: "Gruvbox", appearance: "dark", background: "#282828" },
  { id: "gruvbox-light", label: "Gruvbox Light", appearance: "light", background: "#f2e5bc" },
  { id: "noctis", label: "Noctis", appearance: "dark", background: "#052529" },
  { id: "noctis-lux", label: "Noctis Lux", appearance: "light", background: "#f9f1e1" },
  { id: "fallout", label: "Fallout", appearance: "dark", background: "#102b30" },
  { id: "ivory-petrol", label: "Ivory & Petrol", appearance: "light", background: "#e5ddcd" },
  { id: "solarized-dark", label: "Solarized Dark", appearance: "dark", background: "#002b36" },
  { id: "solarized-light", label: "Solarized Light", appearance: "light", background: "#f5efdc" },
  { id: "one-dark-pro", label: "One Dark Pro", appearance: "dark", background: "#282c34" },
  { id: "atom-one-light", label: "Atom One Light", appearance: "light", background: "#eaeaeb" },
  { id: "rose-pine", label: "Rosé Pine", appearance: "dark", background: "#191724" },
  { id: "rose-pine-dawn", label: "Rosé Pine Dawn", appearance: "light", background: "#faf4ed" },
  { id: "ayu-dark", label: "Ayu Dark", appearance: "dark", background: "#0d1017" },
  { id: "ayu-light", label: "Ayu Light", appearance: "light", background: "#f3f4f5" },
  { id: "monokai-pro", label: "Monokai Pro", appearance: "dark", background: "#2d2a2e" },
  { id: "synthwave-84", label: "SynthWave ’84", appearance: "dark", background: "#262335" },
  { id: "lumon", label: "Lumon", appearance: "dark", background: "#1b2d40" },
  { id: "as400", label: "AS/400", appearance: "dark", background: "#000000" },
] as const;

export type KintsugiTheme = (typeof kintsugiThemes)[number]["id"];

export function isKintsugiTheme(value: unknown): value is KintsugiTheme {
  return kintsugiThemes.some((theme) => theme.id === value);
}

export function themeAppearance(theme: KintsugiTheme): "light" | "dark" {
  return kintsugiThemes.find(({ id }) => id === theme)!.appearance;
}

/**
 * The theme's `color-scheme`. Light themes say `light only` so browsers that adapt light
 * pages under a dark system (Safari's Adaptive Dark Mode, Chrome's Auto Dark Mode) leave
 * them alone. Safari reads this from the head before the page renders.
 */
export function themeColorScheme(theme: KintsugiTheme): "light only" | "dark" {
  return themeAppearance(theme) === "light" ? "light only" : "dark";
}

/** Kintsugi draws its own light and dark themes, so it also asks Dark Reader not to restyle it. */
export function themeColorSchemeMetaHtml(theme: KintsugiTheme): string {
  return `<meta name="color-scheme" content="${themeColorScheme(theme)}"><meta name="darkreader-lock">`;
}

const themeSettingsSchema = Type.Object({ theme: Type.Optional(Type.String()) });

/** Parse the app's theme.json, which Kintsugi System also reads. `undefined` means no file. */
export function parseThemeSettings(text: string | undefined, fallback: KintsugiTheme): KintsugiTheme {
  const settings: unknown = text === undefined ? {} : JSON.parse(text);
  if (!Value.Check(themeSettingsSchema, settings)) throw new Error("Invalid theme settings");
  return isKintsugiTheme(settings.theme) ? settings.theme : fallback;
}
