import type { AcpPermissionRequest } from "@kintsugi/acp/protocol";

type PermissionOption = AcpPermissionRequest["options"][number];
const maxPending = 8;
const maxOptions = 12;
const decisionTimeoutMs = 120_000;

export interface AcpApproval {
  id: string;
  title: string;
  options: readonly PermissionOption[];
}

/** Approval cards are transient. Kintsugi never auto-answers or saves a policy. */
export class AcpApprovals {
  private readonly pending = new Map<string, { view: AcpApproval; finish(optionId?: string): void }>();

  constructor(private readonly changed: () => void, private readonly requestAttention: () => void, private readonly persistentChoices = false) {}

  get views(): AcpApproval[] { return [...this.pending.values()].map(item => item.view); }

  request(request: AcpPermissionRequest, signal: AbortSignal): Promise<string | undefined> {
    const options = request.options.filter(option => this.persistentChoices || option.kind === "allow_once" || option.kind === "reject_once");
    if (!options.length || options.length > maxOptions || signal.aborted || this.pending.size >= maxPending) return Promise.resolve(undefined);
    const id = crypto.randomUUID();
    const decision = Promise.withResolvers<string | undefined>();
    const dismiss = () => finish();
    const timer = setTimeout(dismiss, decisionTimeoutMs);
    timer.unref();
    const finish = (optionId?: string) => {
      if (!this.pending.delete(id)) return;
      clearTimeout(timer);
      signal.removeEventListener("abort", dismiss);
      decision.resolve(optionId);
      this.changed();
    };
    this.pending.set(id, { view: { id, title: (request.toolCall.title || "Tool request").slice(0, 256), options }, finish });
    signal.addEventListener("abort", dismiss, { once: true });
    this.changed();
    this.requestAttention();
    return decision.promise;
  }

  decide(id: string, optionId?: string): boolean {
    const item = this.pending.get(id);
    if (!item || (optionId !== undefined && !item.view.options.some(option => option.optionId === optionId))) return false;
    item.finish(optionId);
    return true;
  }

  cancelAll(): void { for (const item of this.pending.values()) item.finish(); }
}
