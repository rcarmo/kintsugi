import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAgentPromptSender, registerAgentRequestReceiptChecker } from "@kintsugi/agent/server/request-receipts";
import type { CommentPlacement } from "../src/comments.ts";
import type { ChangesSnapshot } from "../src/server/snapshot.ts";
import { createReviewDeliveryStore } from "../src/server/review-delivery.ts";
import { handleReviewDelivery } from "../src/server/review-web.ts";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

function snapshot(id = "snapshot", repository = ""): ChangesSnapshot {
  return {
    id, repository,
    index: { phase: "not-git" },
    stats: [], files: new Map(),
    history: { id: "history", tips: [], indexTree: "", emptyTree: "", aheadIds: new Set(), hasStaged: false, hasMore: false, loaded: 0, phase: "not-git", commits: [], topology: [], references: [], endpoints: { target: "working" } },
    endpoints: { base: "head", target: "working" }, label: "Uncommitted", baseLabel: "HEAD", targetLabel: "Working tree",
  };
}

function fixture(repository = "") {
  const dataDir = mkdtempSync(join(tmpdir(), "review-web-")); directories.push(dataDir);
  const deliveries = createReviewDeliveryStore({ dataDir });
  const workspaceId = `review-${crypto.randomUUID()}`;
  const agent = { id: `agent-${crypto.randomUUID()}`, title: "Reviewer" };
  const comment: CommentPlacement = {
    id: "comment", revision: 1, copiedRevision: 0, body: "Handle this error", path: "example.ts", side: "additions", start: 1, end: 1,
    comparison: { key: "uncommitted", label: "Uncommitted", baseLabel: "HEAD", targetLabel: "Working tree", base: "head", target: "working", repository },
    anchor: { code: ["fetch(url)"], before: [], after: [] }, status: "other",
  };
  let current = snapshot("snapshot", repository);
  const comments = { list: (_workspace: string, selected = "") => selected === repository ? [comment] : [] };
  const dependencies = {
    deliveries,
    comments,
    requireAgent: async (workspace: string, id: string) => {
      if (workspace !== workspaceId || id !== agent.id) throw new Error("Unexpected Agent identity");
      return agent;
    },
  };
  const post = async (operation: string, input: { key?: string; repository?: string; agentId?: string; id?: string; status?: "queued" | "uncertain" | "failed"; confirmAbsent?: boolean }) => {
    const url = `http://kintsugi.test/workspaces/${encodeURIComponent(workspaceId)}/changes/review-delivery/${operation}`;
    const request = new Request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: current.id, repository: current.repository ?? "", operationId: crypto.randomUUID(), ...input }) });
    return await handleReviewDelivery(request, new URL(url), async () => current, dependencies)!;
  };
  const prepare = async () => {
    const response = await post("prepare", { agentId: agent.id });
    expect(response?.status).toBe(200);
    return deliveries.list(workspaceId, agent.id).at(-1)!;
  };
  return { deliveries, workspaceId, agent, comment, dependencies, post, prepare, setSnapshot: (next: ChangesSnapshot) => { current = next; } };
}

test("registered server sender receives the exact confirmed recipient, body and request ID", async () => {
  const { deliveries, workspaceId, agent, post, prepare } = fixture();
  const resolved: string[][] = [];
  const inputs: { text: string; requestId: string }[] = [];
  const kind = `review-route-${crypto.randomUUID()}`;
  registerAgentPromptSender(kind, async (workspace, id) => {
    resolved.push([workspace, id]);
    if (workspace !== workspaceId || id !== agent.id) return undefined;
    return async input => { inputs.push(input); };
  });
  registerAgentRequestReceiptChecker(kind, async (workspace, id, requestId) => workspace === workspaceId && id === agent.id ? inputs.some(input => input.requestId === requestId) : undefined);
  const batch = await prepare();
  const begin = await post("begin", { id: batch.id });
  expect(begin?.status).toBe(200);
  expect(resolved).toContainEqual([workspaceId, agent.id]);
  expect(inputs).toEqual([{ text: batch.prompt, requestId: batch.id }]);
  expect(deliveries.get(workspaceId, batch.id).status).toBe("queued");
  expect(begin!.headers.get("x-kintsugi-review-delivery")).toBe("server");
  expect(await begin!.text()).not.toContain(batch.prompt);
  const ack = await post("ack", { id: batch.id, status: "queued" });
  expect(ack?.status).toBe(409);
  expect(await ack!.text()).toContain("Use Check delivery");
  expect(deliveries.get(workspaceId, batch.id).status).toBe("queued");
});

test("begin rejects stale comparison and repository values before registered transport", async () => {
  const { deliveries, workspaceId, agent, post, prepare, setSnapshot } = fixture("api");
  let sent = 0;
  const kind = `review-stale-${crypto.randomUUID()}`;
  registerAgentPromptSender(kind, async (workspace, id) => workspace === workspaceId && id === agent.id ? async () => { sent++; } : undefined);
  registerAgentRequestReceiptChecker(kind, async (workspace, id) => workspace === workspaceId && id === agent.id ? true : undefined);
  const batch = await prepare();
  setSnapshot(snapshot("changed-snapshot", "api"));
  expect((await post("begin", { id: batch.id, key: "snapshot", repository: "api" }))?.status).toBe(409);
  expect(sent).toBe(0);
  expect(deliveries.get(workspaceId, batch.id).status).toBe("prepared");
  setSnapshot(snapshot("changed-snapshot", ""));
  expect((await post("begin", { id: batch.id, key: "changed-snapshot", repository: "api" }))?.status).toBe(409);
  expect(sent).toBe(0);
});

test("active server sends reject check and not-delivered actions until transport settles", async () => {
  const { deliveries, workspaceId, agent, post, prepare } = fixture();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const kind = `review-active-${crypto.randomUUID()}`;
  registerAgentPromptSender(kind, async (workspace, id) => workspace === workspaceId && id === agent.id ? async () => { started.resolve(); await release.promise; } : undefined);
  registerAgentRequestReceiptChecker(kind, async (workspace, id) => workspace === workspaceId && id === agent.id ? true : undefined);
  const batch = await prepare();
  const begin = post("begin", { id: batch.id });
  await started.promise;
  expect(deliveries.isSending(batch.id)).toBe(true);
  expect((await post("check", { id: batch.id }))?.status).toBe(409);
  expect((await post("not-delivered", { id: batch.id, confirmAbsent: true }))?.status).toBe(409);
  release.resolve();
  expect((await begin)?.status).toBe(200);
  expect(deliveries.get(workspaceId, batch.id).status).toBe("queued");
});

test("server route renders safe authoritative failure and ambiguous receipt outcomes", async () => {
  const secret = `transport-secret-${crypto.randomUUID()}`;
  const outcomes: { receipt: () => Promise<boolean | undefined>; status: "failed" | "queued" | "uncertain" }[] = [
    { receipt: async () => false, status: "failed" },
    { receipt: async () => true, status: "queued" },
    { receipt: async () => { throw new Error(secret); }, status: "uncertain" },
  ];
  for (const outcome of outcomes) {
    const { deliveries, workspaceId, agent, post, prepare } = fixture();
    const kind = `review-outcome-${crypto.randomUUID()}`;
    registerAgentPromptSender(kind, async (workspace, id) => workspace === workspaceId && id === agent.id ? async () => { throw new Error(secret); } : undefined);
    registerAgentRequestReceiptChecker(kind, async (workspace, id) => workspace === workspaceId && id === agent.id ? outcome.receipt() : undefined);
    const batch = await prepare();
    const response = await post("begin", { id: batch.id });
    const body = await response!.text();
    expect(response?.status).toBe(200);
    expect(response?.headers.get("x-kintsugi-review-delivery")).toBe("server");
    expect(body).not.toContain(secret);
    expect(deliveries.get(workspaceId, batch.id).status).toBe(outcome.status);
  }
});
