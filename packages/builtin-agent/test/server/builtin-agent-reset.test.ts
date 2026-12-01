import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { agentAttachmentDraftId, findStagedAttachment, stageAttachment } from "@kintsugi/prompt/server";
import { createAgentPlanStore } from "@kintsugi/agent/server/plan";
import { ensureDefaultWorkspaceAgent, listWorkspaceAgents } from "../../src/server/agent-store.ts";
import { openDurableHistoryReader } from "../../src/server/durable-history-reader.ts";
import { durableWorkspaceOwner, resetWorkspaceAgentRuntimes, retainedDurableWorkspaceOwner, suspendAllDurableWorkspaceOwners } from "../../src/server/runtime.ts";
import { resetBuiltinWorkspaceAgents } from "../../src/server/reset.ts";
import { assertBuiltinWorkspaceAgentGeneration, beginBuiltinWorkspaceAgentReset, builtinWorkspaceAgentGeneration, recoverPendingBuiltinWorkspaceAgentReset } from "../../src/server/builtin-agent-reset-storage.ts";
import { readInitialPromptDraft, stageInitialPrompt } from "../../src/server/initial-prompt-draft.ts";

let directory: string | undefined;
const originalDataDir = process.env.KINTSUGI_DATA_DIR;

afterEach(async () => {
  await suspendAllDurableWorkspaceOwners();
  if (originalDataDir === undefined) delete process.env.KINTSUGI_DATA_DIR;
  else process.env.KINTSUGI_DATA_DIR = originalDataDir;
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

function loadWithFaux() {
  const models = createModels();
  const faux = fauxProvider({ tokensPerSecond: 100_000, models: [{ id: "test", input: ["text", "image"] }] });
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage("Before reset")]);
  return {
    harness: async () => ({ models, registry: createRegistry() }),
    prepare: async () => ({ model: { provider: "faux", modelId: "test" } }),
    expand: async (_workspace: string, text: string) => text,
    validateModel: async (_ref: { provider: string; modelId: string } | undefined) => {},
    ready: async () => {},
  };
}

test("reset discards Builtin Agent context while retaining plans and unrelated data", async () => {
  directory = await mkdtemp(join(tmpdir(), "builtin-agent-reset-"));
  process.env.KINTSUGI_DATA_DIR = directory;
  const workspaceId = "reset-target";
  const metadata = join(directory, "workspaces", workspaceId, "metadata");
  await mkdir(metadata, { recursive: true });
  await writeFile(join(metadata, "settings.json"), JSON.stringify({ keep: "workspace settings" }));
  const workspaceFile = join(directory, "workspaces", workspaceId, "repository", "keep.txt");
  await mkdir(join(directory, "workspaces", workspaceId, "repository"), { recursive: true });
  await writeFile(workspaceFile, "uncommitted workspace file");

  const agent = await ensureDefaultWorkspaceAgent(workspaceId);
  const plans = createAgentPlanStore(directory);
  plans.change(workspaceId, agent.agentId, { action: "write", markdown: "- [-] Keep this plan\n- [ ] Continue after reset" });
  const planBefore = await readFile(join(metadata, "agent-plans.json"), "utf8");
  await stageInitialPrompt(workspaceId, agent.agentId, "Discard this draft");
  const draft = agentAttachmentDraftId(workspaceId, agent.agentId);
  const attachment = await stageAttachment(draft, new File(["secret draft"], "draft.txt"));

  const load = loadWithFaux();
  let owner = await retainedDurableWorkspaceOwner(agent.path, workspaceId, {}, load);
  const root = await owner.agent(agent);
  const submission = await root.submit({ requestId: "before-reset", text: "This transcript must disappear" });
  await submission.wait(BACKGROUND_CONTEXT);
  const child = await owner.agent({ agentId: "reset-child", label: "Worker", title: "Child", parentId: agent.agentId, rootId: agent.agentId, taskName: "reset_test" });
  const childDraft = agentAttachmentDraftId(workspaceId, "reset-child");
  const childAttachment = await stageAttachment(childDraft, new File(["child draft"], "child.txt"));
  const oldRootId = crypto.randomUUID();
  const oldChildId = crypto.randomUUID();
  const oldRootDraft = agentAttachmentDraftId(workspaceId, oldRootId);
  const oldRootAttachment = await stageAttachment(oldRootDraft, new File(["old root draft"], "old-root.txt"));
  const oldChildDraft = agentAttachmentDraftId(workspaceId, oldChildId);
  const oldChildAttachment = await stageAttachment(oldChildDraft, new File(["old child draft"], "old-child.txt"));
  const oldShare = join(directory, "session-shares", "old-topic");
  await mkdir(join(oldShare, "subagents", workspaceId), { recursive: true });
  await writeFile(join(oldShare, `builtin--old-topic--${workspaceId}--agent-7--${oldRootId}.archived.jsonl`), "old archived transcript");
  await writeFile(join(oldShare, `builtin--old-topic--${workspaceId}--agent-7--${oldRootId}.title`), "Old root");
  await writeFile(join(oldShare, "subagents", workspaceId, "state.json"), JSON.stringify({ agents: [{ id: oldChildId, rootId: oldRootId }] }));
  await writeFile(join(oldShare, "subagents", workspaceId, `${oldChildId}.jsonl`), "old child transcript");
  await writeFile(join(oldShare, "SUBAGENTS.md"), "shared documentation");
  const oldSibling = join(oldShare, "subagents", "other-workspace");
  await mkdir(oldSibling, { recursive: true });
  await writeFile(join(oldSibling, "state.json"), "other state");
  expect(await root.userMessages()).toEqual(["This transcript must disappear"]);
  const reader = await openDurableHistoryReader(agent.path, workspaceId);

  const sibling = await ensureDefaultWorkspaceAgent("reset-sibling");
  const siblingMarker = join(sibling.path, "keep.txt");
  await mkdir(sibling.path, { recursive: true });
  await writeFile(siblingMarker, "other workspace");
  const generation = await builtinWorkspaceAgentGeneration(workspaceId);

  await resetBuiltinWorkspaceAgents(workspaceId);

  expect(await builtinWorkspaceAgentGeneration(workspaceId)).not.toBe(generation);
  await expect(assertBuiltinWorkspaceAgentGeneration(workspaceId, generation)).rejects.toThrow("out of date");
  expect(await Bun.file(join(metadata, "agent-plans.json")).text()).toBe(planBefore);
  expect(await Bun.file(join(metadata, "agents.json")).exists()).toBe(false);
  expect(await Bun.file(join(metadata, "settings.json")).json()).toEqual({ keep: "workspace settings" });
  expect(await Bun.file(workspaceFile).text()).toBe("uncommitted workspace file");
  expect(await Bun.file(siblingMarker).text()).toBe("other workspace");
  expect(await Bun.file(agent.path).exists()).toBe(false);
  expect(await readInitialPromptDraft(workspaceId, agent.agentId)).toBeUndefined();
  expect(await findStagedAttachment(draft, attachment.id)).toBeUndefined();
  expect(await findStagedAttachment(childDraft, childAttachment.id)).toBeUndefined();
  expect(await findStagedAttachment(oldRootDraft, oldRootAttachment.id)).toBeUndefined();
  expect(await findStagedAttachment(oldChildDraft, oldChildAttachment.id)).toBeUndefined();
  expect(await Bun.file(join(oldShare, `builtin--old-topic--${workspaceId}--agent-7--${oldRootId}.archived.jsonl`)).exists()).toBe(false);
  expect(await Bun.file(join(oldShare, "subagents", workspaceId)).exists()).toBe(false);
  expect(await Bun.file(join(oldShare, "SUBAGENTS.md")).text()).toBe("shared documentation");
  expect(await Bun.file(join(oldSibling, "state.json")).text()).toBe("other state");
  await expect(reader.catalog()).rejects.toThrow();
  await expect(root.userMessages()).rejects.toThrow();
  await expect(child.settings()).rejects.toThrow();

  expect(await listWorkspaceAgents(workspaceId)).toEqual([]);
  const replacement = await ensureDefaultWorkspaceAgent(workspaceId);
  expect(replacement.agentId).not.toBe(agent.agentId);
  owner = await retainedDurableWorkspaceOwner(replacement.path, workspaceId, {}, loadWithFaux());
  const fresh = await owner.agent(replacement);
  expect(await fresh.userMessages()).toEqual([]);
  expect((await owner.catalog()).filter(record => record.agentId === replacement.agentId)).toHaveLength(1);
  expect((await owner.catalog()).some(record => record.agentId === "reset-child")).toBe(false);
  expect(await listWorkspaceAgents(workspaceId)).toEqual([replacement]);
});

test("reset aborts active work without waiting for a later readiness probe", async () => {
  directory = await mkdtemp(join(tmpdir(), "builtin-agent-reset-active-"));
  process.env.KINTSUGI_DATA_DIR = directory;
  const agent = await ensureDefaultWorkspaceAgent("active-reset");
  const models = createModels();
  const faux = fauxProvider({ tokensPerSecond: 100_000 });
  models.setProvider(faux.provider);
  const started = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const registry = createRegistry();
  registry.install(defineExtension({ name: "reset-hold", tools: [defineTool({
    name: "hold", description: "Wait", parameters: Type.Object({}), replay: "safe",
    async execute(_args, _api, context) {
      started.resolve();
      return new Promise<never>((_resolve, reject) => context.abortSignal!.addEventListener("abort", () => {
        aborted.resolve();
        reject(context.abortSignal!.reason);
      }, { once: true }));
    },
  })] }));
  faux.setResponses([fauxAssistantMessage([{ type: "toolCall", id: "hold", name: "hold", arguments: {} }], { stopReason: "toolUse" })]);
  let readyCalls = 0;
  let offline = false;
  let purged = false;
  const owner = await retainedDurableWorkspaceOwner(agent.path, agent.workspaceId, {}, {
    harness: async () => ({ models, registry }),
    prepare: async () => ({ model: { provider: "faux", modelId: "faux-1" } }),
    expand: async (_workspace, text) => text,
    validateModel: async () => {},
    purge: async (workspaceId) => { expect(workspaceId).toBe(agent.workspaceId); purged = true; },
    ready: async () => { readyCalls++; if (offline) throw new Error("workspace went offline"); },
  });
  const controller = await owner.agent(agent);
  await controller.submit({ requestId: "active", text: "Start active work" });
  await started.promise;
  await controller.submit({ requestId: "queued", text: "Queued before reset", whenBusy: "followUp" });
  offline = true;

  await resetBuiltinWorkspaceAgents(agent.workspaceId);
  await aborted.promise;

  expect(purged).toBe(true);
  expect(readyCalls).toBeGreaterThanOrEqual(2);
  await expect(controller.userMessages()).rejects.toThrow();
  expect(await Bun.file(agent.path).exists()).toBe(false);
});

test("failed cleanup leaves the closed journal inaccessible until a retry", async () => {
  directory = await mkdtemp(join(tmpdir(), "builtin-agent-reset-retry-"));
  process.env.KINTSUGI_DATA_DIR = directory;
  const agent = await ensureDefaultWorkspaceAgent("retry-reset");
  const owner = await retainedDurableWorkspaceOwner(agent.path, agent.workspaceId, {}, {
    ...loadWithFaux(),
    purge: async () => { throw new Error("temporarily offline"); },
  });
  await owner.agent(agent);
  await expect(resetBuiltinWorkspaceAgents(agent.workspaceId)).rejects.toThrow("temporarily offline");
  await expect(owner.catalog()).rejects.toThrow();
  await expect(openDurableHistoryReader(agent.path, agent.workspaceId)).rejects.toThrow("being reset");
  expect(await Bun.file(join(agent.path, "agent.sqlite")).exists()).toBe(true);

  await resetWorkspaceAgentRuntimes(agent.workspaceId, async () => {});
  expect(await listWorkspaceAgents(agent.workspaceId)).toEqual([]);
  expect(await Bun.file(join(agent.path, "agent.sqlite")).exists()).toBe(false);
});

test("a reset owns owner publication that starts in the same turn", async () => {
  directory = await mkdtemp(join(tmpdir(), "builtin-agent-reset-race-"));
  process.env.KINTSUGI_DATA_DIR = directory;
  await mkdir(join(directory, "workspaces", "owner-race", "metadata"), { recursive: true });

  const opening = durableWorkspaceOwner("owner-race");
  const resetting = resetWorkspaceAgentRuntimes("owner-race", async () => {});

  await expect(opening).rejects.toThrow("being reset");
  await resetting;
});

test("a pending reset is completed before the durable context can reopen", async () => {
  directory = await mkdtemp(join(tmpdir(), "builtin-agent-reset-recovery-"));
  process.env.KINTSUGI_DATA_DIR = directory;
  const workspaceId = "pending-reset";
  const agent = await ensureDefaultWorkspaceAgent(workspaceId);
  await stageInitialPrompt(workspaceId, agent.agentId, "old draft");
  const plan = createAgentPlanStore(directory).change(workspaceId, agent.agentId, { action: "write", markdown: "- [ ] Preserve me" });
  await mkdir(agent.path, { recursive: true });
  await writeFile(join(agent.path, "agent.sqlite"), "pending journal");
  await beginBuiltinWorkspaceAgentReset(workspaceId, [agent.agentId]);
  await expect(builtinWorkspaceAgentGeneration(workspaceId)).rejects.toThrow("being reset");

  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let purges = 0;
  const first = recoverPendingBuiltinWorkspaceAgentReset(workspaceId, async () => {
    purges++;
    started.resolve();
    await resume.promise;
  });
  await started.promise;
  const second = recoverPendingBuiltinWorkspaceAgentReset(workspaceId, async () => { purges++; });
  resume.resolve();
  expect(await Promise.all([first, second])).toEqual([true, false]);
  expect(purges).toBe(1);

  expect(await Bun.file(agent.path).exists()).toBe(false);
  expect(await readInitialPromptDraft(workspaceId, agent.agentId)).toBeUndefined();
  expect(createAgentPlanStore(directory).read(workspaceId, agent.agentId).markdown).toBe(plan.markdown);
  expect(await listWorkspaceAgents(workspaceId)).toEqual([]);
});
