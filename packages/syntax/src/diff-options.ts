import { kintsugiThemeName } from "./theme.ts";

const changedLineCSS = `[data-line-type="change-addition"], [data-line-type="change-deletion"] { --mix-light: var(--diff-line-mix, 80%); --mix-dark: 80%; }`;
export const wordDiffCSS = `[data-line-type="change-addition"] [data-diff-span] { background-color: color-mix(in srgb, var(--diffs-addition-base) var(--diff-word-mix, 20%), transparent); } [data-line-type="change-deletion"] [data-diff-span] { background-color: color-mix(in srgb, var(--diffs-deletion-base) var(--diff-word-mix, 20%), transparent); }`;
export const editorActiveLineCSS = `[data-line][data-editor-active-line]::after { box-shadow: none !important; } [data-line][data-editor-active-line] { background-color: color-mix(in srgb, var(--diffs-fg) 4%, transparent) !important; }`;
const changesLayoutCSS = `[data-code] { padding-block: 0; overflow-x: auto; }`;

/** How every Pierre surface highlights code: with Highlights, in the design system's syntax palette. */
export const pierreHighlightOptions = {
  preferredHighlighter: "highlights" as const,
  theme: kintsugiThemeName,
  themeType: "dark" as const,
};

function diffOptions(presentation: "changes" | "tool") {
  const changes = presentation === "changes";
  return {
    ...pierreHighlightOptions,
    diffStyle: "unified" as const,
    overflow: "wrap" as const,
    disableLineNumbers: true,
    disableFileHeader: true,
    hunkSeparators: changes ? "line-info" as const : "simple" as const,
    expansionLineCount: changes ? 40 : 3,
    collapsedContextThreshold: changes ? 6 : 0,
    lineDiffType: changes ? "none" as const : "word-alt" as const,
    stickyHeader: false,
    unsafeCSS: changes ? `${changedLineCSS} ${wordDiffCSS} ${changesLayoutCSS}` : changedLineCSS,
  };
}

export const changesDiffOptions = diffOptions("changes");
export const toolDiffOptions = diffOptions("tool");
