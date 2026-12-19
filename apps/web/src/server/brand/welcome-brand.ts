import letteringSvg from "./lettering.svg" with { type: "text" };

export function welcomeBrandHtml(): string {
  return `<div class="workspace-empty-welcome-brand" role="img" aria-label="Kintsugi">${letteringSvg}<img src="/brand/artwork.png" width="1200" height="630" alt="" aria-hidden="true" /></div>`;
}
