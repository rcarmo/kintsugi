import { pathToFileURL } from "node:url";
import { invalidArguments, type JsonObject } from "@kintsugi/core";
import type { WorkspaceAgentInput } from "@kintsugi/shared";

const imageMax = 12 * 1024 * 1024;
export const maxPromptText = 24_000;

export function acpPrompt(input: WorkspaceAgentInput, imageSupported: boolean) {
  const text = [input.text, ...input.attachmentNotes].filter(Boolean).join("\n\n");
  if ((!text.trim() && !input.images.length) || text.length > maxPromptText) throw invalidArguments("Enter a prompt of up to 24,000 characters or attach an image");
  if (input.images.length && !imageSupported) throw invalidArguments("This ACP executable does not advertise image support");
  if (input.images.reduce((size, image) => size + image.data.length, 0) > imageMax) throw invalidArguments("Send at most 12 MiB of encoded ACP image data per prompt");
  const blocks: JsonObject[] = text ? [{ type: "text", text }] : [];
  for (const note of input.attachmentNotes) {
    // These are attachment copies the host made, not paths supplied by the ACP agent.
    const path = /^\[Attached file copied into the workspace at (\/tmp\/kintsugi-attachments\/[^/\r\n]+)\]$/.exec(note)?.[1];
    if (path) blocks.push({ type: "resource_link", uri: pathToFileURL(path).href, name: path.slice(path.lastIndexOf("/") + 1) });
  }
  for (const image of input.images) blocks.push({ type: "image", mimeType: image.mimeType, data: image.data });
  return { text: text || "[Image attached]", blocks };
}
