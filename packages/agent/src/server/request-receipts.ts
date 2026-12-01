const checkers = new Map<string, (workspaceId: string, agentId: string, requestId: string) => Promise<boolean | undefined>>();
/** A checker returns undefined for Agent kinds it does not own. Checking never submits input. */
export function registerAgentRequestReceiptChecker(kind: string, check: (workspaceId: string, agentId: string, requestId: string) => Promise<boolean | undefined>): void { checkers.set(kind, check); }
export async function agentRequestWasAccepted(workspaceId: string, agentId: string, requestId: string): Promise<boolean | undefined> {
  for (const check of checkers.values()) { const accepted = await check(workspaceId, agentId, requestId); if (accepted !== undefined) return accepted; }
  return undefined;
}

export type AgentPromptSender = (prompt: { text: string; requestId: string }) => Promise<void>;
type AgentPromptSenderResolver = (workspaceId: string, agentId: string) => Promise<AgentPromptSender | undefined>;
const promptSenders = new Map<string, AgentPromptSenderResolver>();

/** A sender admits host-generated text without reading or clearing the composer draft. */
export function registerAgentPromptSender(kind: string, resolve: AgentPromptSenderResolver): void { promptSenders.set(kind, resolve); }
export async function resolveAgentPromptSender(workspaceId: string, agentId: string): Promise<AgentPromptSender | undefined> {
  for (const resolve of promptSenders.values()) {
    const sender = await resolve(workspaceId, agentId);
    if (sender) return sender;
  }
  return undefined;
}
