/// <reference lib="dom" />

import { Controller } from "@hotwired/stimulus";
import { copyTextToClipboard } from "@kintsugi/shared";
import { showButtonConfirmation } from "../button-confirmation/button-confirmation-controller.ts";

export class CopyButtonController extends Controller<HTMLButtonElement> {
  async copy(event: MouseEvent): Promise<void> {
    event.preventDefault();
    event.stopPropagation();
    const region = this.element.closest<HTMLElement>(".copy-region");
    // A reply can contain its own code-block copy actions. Ignore those nested sources.
    const source = region && [...region.querySelectorAll<HTMLElement>("[data-copy-source]")]
      .find(candidate => candidate.closest(".copy-region") === region &&
        (!region.hasAttribute("data-copy-visible-source") || candidate.getClientRects().length > 0));
    // Raw Markdown can live in an existing source attribute or a streamed text node.
    const sourceAttribute = region?.dataset.copySourceAttribute;
    const text = this.element.dataset.copyText ?? (sourceAttribute ? region?.getAttribute(sourceAttribute)
      : source?.dataset.copySource === "text" ? source.textContent : source?.innerText);
    if (text == null || (source && !text)) return;
    await copyTextToClipboard(text);
    showButtonConfirmation(this.element);
  }
}
