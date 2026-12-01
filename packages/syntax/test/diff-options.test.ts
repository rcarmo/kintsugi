import { expect, test } from "bun:test";
import { changesDiffOptions, toolDiffOptions, wordDiffCSS } from "../src/diff-options.ts";

test("light diff tints are appearance-aware without changing the dark fallback", () => {
  expect(changesDiffOptions.unsafeCSS).toContain("--mix-light: var(--diff-line-mix, 80%)");
  expect(toolDiffOptions.unsafeCSS).toContain("--mix-dark: 80%");
  expect(wordDiffCSS).toContain("var(--diff-word-mix, 20%)");
});
