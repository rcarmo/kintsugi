import { expect, test } from "bun:test";
import { isKintsugiTheme, kintsugiThemes, parseThemeSettings, themeAppearance, themeColorScheme, themeColorSchemeMetaHtml } from "../src/theme.ts";

const additions = [
  "crema", "porcelain", "github-light", "vscode-dark-modern", "vscode-light-modern", "graphite", "paper",
  "oled", "accessible-dark", "accessible-light", "nord-light", "tokyo-night-light", "catppuccin-latte",
  "alucard", "gruvbox-light", "noctis-lux", "ivory-petrol", "solarized-dark", "solarized-light",
  "one-dark-pro", "atom-one-light", "rose-pine", "rose-pine-dawn", "ayu-dark", "ayu-light",
] as const;

for (const theme of additions) {
  test(`persisted theme ${theme} is recognised without falling back`, () => {
    expect(isKintsugiTheme(theme)).toBe(true);
    expect(parseThemeSettings(JSON.stringify({ theme }), "nord")).toBe(theme);
  });
}

test("theme catalogue reports 18 light and 21 dark themes", () => {
  expect(kintsugiThemes.filter(theme => theme.appearance === "light")).toHaveLength(18);
  expect(kintsugiThemes.filter(theme => theme.appearance === "dark")).toHaveLength(21);
});

test("existing theme settings retain their identities and defaults", () => {
  for (const theme of ["daylight", "cappuccino", "tokyo-night", "midnight", "nord"] as const) {
    expect(parseThemeSettings(JSON.stringify({ theme }), "daylight")).toBe(theme);
  }
  expect(parseThemeSettings(undefined, "cappuccino")).toBe("cappuccino");
  expect(parseThemeSettings("{}", "nord")).toBe("nord");
  expect(parseThemeSettings('{"theme":"removed-theme"}', "nord")).toBe("nord");
  expect(isKintsugiTheme("petrol")).toBe(false);
  expect(new Set(kintsugiThemes.map(theme => theme.id)).size).toBe(kintsugiThemes.length);
  expect(themeAppearance("midnight")).toBe("dark");
  expect(themeAppearance("github-light")).toBe("light");
});

test("malformed theme settings remain explicit errors", () => {
  for (const text of ["not JSON", "null", "[]", '{"theme":42}']) expect(() => parseThemeSettings(text, "nord")).toThrow();
});

test("light themes declare a light-only colour scheme so browsers do not adapt them to dark", () => {
  expect(themeColorScheme("accessible-light")).toBe("light only");
  expect(themeColorScheme("daylight")).toBe("light only");
  expect(themeColorScheme("nord")).toBe("dark");
  expect(themeColorSchemeMetaHtml("accessible-light")).toBe('<meta name="color-scheme" content="light only"><meta name="darkreader-lock">');
});
