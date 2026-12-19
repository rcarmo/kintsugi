import { actionLinkHtml } from "@kintsugi/design-system/action-link";
import { contentRowHtml } from "@kintsugi/design-system/content-row";
import { Icons } from "@kintsugi/design-system/icons";
import { escapeHtml, providerBrandIconHtml } from "@kintsugi/shared";

interface TemplateChoice { id: string; title: string; swatchColor?: string }

/** Deterministic swatch color: one of 360 hues at three lightness steps, from an FNV-1a hash of the template id. */
export function workspaceTemplateSwatchColor(workspaceTemplateId: string): string {
  let hash = 0x811c9dc5;
  for (const char of workspaceTemplateId) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0;
  return `oklch(${[0.62, 0.7, 0.78][Math.floor(hash / 360) % 3]} 0.15 ${hash % 360})`;
}

export function workspaceTemplateIconHtml(workspaceTemplate?: Pick<TemplateChoice, "id" | "swatchColor">): string {
  return workspaceTemplate
    ? `<span class="workspace-template-icon" style="--workspace-template-swatch: ${escapeHtml(workspaceTemplate.swatchColor ?? workspaceTemplateSwatchColor(workspaceTemplate.id))}" aria-hidden="true"></span>`
    : '<span class="workspace-template-icon is-empty" aria-hidden="true"></span>';
}

/** Shared template choice: swatch, selection control, and engaged settings action. */
export function workspaceTemplateChoiceHtml(template: TemplateChoice | undefined, options: {
  emptyLabel: string;
  primaryAttributesHtml: string;
  settingsAttributesHtml?: string;
}): string {
  const title = template?.title ?? options.emptyLabel;
  return contentRowHtml({
    kind: "compact", width: "fill",
    label: { kind: "text", text: title },
    leadingHtml: workspaceTemplateIconHtml(template),
    primary: { tag: "button", attributesHtml: options.primaryAttributesHtml },
    engagedActionsHtml: template ? actionLinkHtml({
      href: `/workspace-templates/${encodeURIComponent(template.id)}/settings`,
      variant: "secondary",
      content: { kind: "icon-only", iconHtml: Icons.More, label: `${title} settings` },
      attributesHtml: `data-turbo-frame="_top" data-turbo-stream="true" ${options.settingsAttributesHtml ?? ""}`,
    }) : undefined,
  });
}

export function createRepositoryChoicesHtml(
  providers: readonly { id: string; label: string }[],
  options: { autoSelect: boolean; linkAttributesHtml?: string },
): string {
  const query = options.autoSelect ? "?autoSelect=true" : "";
  const extra = options.linkAttributesHtml ? ` ${options.linkAttributesHtml}` : "";
  return providers.map((provider) => contentRowHtml({
    width: "fill",
    kind: "compact",
    leadingHtml: providerBrandIconHtml(provider.id, provider.label, "brand-icon workspace-template-provider-icon"),
    label: { kind: "text", text: `Create new ${provider.label} repo…` },
    element: { tag: "a", attributesHtml: `href="/workspace-templates/new-repo/${encodeURIComponent(provider.id)}${query}" data-turbo-frame="_top" data-turbo-stream="true"${extra}` },
  })).join("");
}
