import { expect, test } from "bun:test";
import { createWorkspaceAgentResetGate, finishWorkspaceAgentReset } from "../src/server/workspace-agent-reset.ts";

test("Agent reset requires fresh, workspace-specific, single-use confirmation", () => {
  let time = 0;
  const gate = createWorkspaceAgentResetGate(() => time);
  const other = gate.issue("other");
  const old = gate.issue("workspace");
  const current = gate.issue("workspace");
  expect(gate.beginReset("workspace", old).status).toBe("expired");
  expect(gate.beginReset("workspace", other).status).toBe("expired");
  const first = gate.beginReset("workspace", current);
  if (first.status !== "started") throw new Error("Reset was not admitted");
  first.finish();
  expect(gate.beginReset("workspace", current).status).toBe("expired");
  time = 5 * 60 * 1000;
  expect(gate.beginReset("other", other).status).toBe("expired");
});

test("Agent reset refreshes plan retention after cleanup, including a partial reset", async () => {
  let plan = false;
  let retained = false;
  await finishWorkspaceAgentReset(async () => { plan = true; }, () => { retained = plan; });
  expect(retained).toBe(true);
  const resetError = new Error("provider reset failed");
  await expect(finishWorkspaceAgentReset(async () => {
    plan = true;
    throw resetError;
  }, () => { retained = plan; })).rejects.toBe(resetError);
  expect(retained).toBe(true);
  await expect(finishWorkspaceAgentReset(async () => { throw resetError; }, () => { throw new Error("retention write failed"); })).rejects.toBe(resetError);
});

test("Agent reset excludes concurrent mutations in its workspace without blocking another workspace", () => {
  const gate = createWorkspaceAgentResetGate();
  const endSend = gate.beginMutation("workspace")!;
  const endCreate = gate.beginMutation("workspace")!;
  endSend();
  expect(gate.beginReset("workspace", gate.issue("workspace")).status).toBe("busy");
  endCreate();
  const reset = gate.beginReset("workspace", gate.issue("workspace"));
  if (reset.status !== "started") throw new Error("Reset was not admitted");
  expect(gate.isResettingAny()).toBe(true);
  expect(gate.beginMutation("workspace")).toBeNull();
  const other = gate.beginMutation("other");
  expect(other).not.toBeNull();
  other?.();
  expect(gate.beginReset("workspace", gate.issue("workspace")).status).toBe("busy");
  reset.finish();
  expect(gate.isResettingAny()).toBe(false);
  expect(gate.beginMutation("workspace")).not.toBeNull();
});
