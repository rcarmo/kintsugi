import { expect, test } from "bun:test";
import { acpPrompt } from "../src/server/content.ts";

const image = { mimeType: "image/png", data: "AAAA" };
const file = "[Attached file copied into the workspace at /tmp/kintsugi-attachments/report one.txt]";

test("ACP prompts retain text, link delivered workspace files and negotiate images", () => {
  const input = { text: "Review **this**", attachmentNotes: [file], images: [image] };
  expect(() => acpPrompt(input, false)).toThrow("does not advertise image support");
  expect(acpPrompt(input, true)).toEqual({ text: `Review **this**\n\n${file}`, blocks: [
    { type: "text", text: `Review **this**\n\n${file}` },
    { type: "resource_link", uri: "file:///tmp/kintsugi-attachments/report%20one.txt", name: "report one.txt" },
    { type: "image", ...image },
  ] });
  expect(acpPrompt({ text: "", attachmentNotes: [], images: [image] }, true).text).toBe("[Image attached]");
});
