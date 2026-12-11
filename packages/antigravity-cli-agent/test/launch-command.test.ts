import { expect, test } from "bun:test";
import { antigravityLaunchScript } from "../src/server/launch-command.ts";

const session = { id: "agent", directory: "/home/agent/.local/share/kintsugi-agents/agent", turnSignalCommand: "/signal.sh" };
const launchLine = (script: string) => script.slice(script.lastIndexOf('"$HOME/.local/bin/agy"')).trimEnd();

test("a new Agent starts agy with its model, effort, prompt and attached images", () => {
  const script = antigravityLaunchScript(
    { text: "-fix the bug", images: [], attachmentNotes: ["Attached: notes.md"] },
    ["/tmp/0.png"],
    { model: "antigravity::claude-opus-5-5", thinkingLevel: "high" },
    session,
  );
  expect(launchLine(script)).toBe(`"$HOME/.local/bin/agy" '--dangerously-skip-permissions' '--settings' '{"trustedWorkspaces":["/work"]}' '--model' 'claude-opus-5-5' '--effort' 'high' '--prompt-interactive=-fix the bug

Attached: notes.md

Read the attached image at "/tmp/0.png".'`);
  expect(script).toContain("https://antigravity.google/cli/install.sh");
  expect(script).toContain("$HOME/.gemini/config/plugins/kintsugi");
});

test("a restored Agent resumes its conversation without a new prompt", () => {
  expect(launchLine(antigravityLaunchScript({ text: "", images: [], attachmentNotes: [] }, [], {}, session, "11111111-2222-3333-4444-555555555555")))
    .toBe(`"$HOME/.local/bin/agy" '--dangerously-skip-permissions' '--settings' '{"trustedWorkspaces":["/work"]}' '--conversation' '11111111-2222-3333-4444-555555555555'`);
});
