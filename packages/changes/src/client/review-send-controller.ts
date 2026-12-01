import { agentComposerSendPromptEvent, workspaceAgentSurfacePreparationEvent, type AgentComposerDeliveryResult, type AgentComposerSendPromptDetail, type WorkspaceAgentSurfacePreparationDetail, type WorkspaceClientControllerConstructor } from "@kintsugi/shared";
import { Type } from "typebox";
import { Value } from "typebox/value";

const browserOutboxSchema = Type.Object({ id: Type.String({ minLength: 1, maxLength: 64 }), agentId: Type.String({ minLength: 1, maxLength: 200 }), text: Type.String({ maxLength: 50000 }) }, { additionalProperties: false });
type BrowserOutbox = { id: string; agentId: string; text: string };

class BrowserDeliveryError extends Error {
  constructor(readonly result: "failed" | "uncertain") { super(result === "failed" ? "The prompt was not sent." : "Delivery acknowledgement was lost."); }
}

async function deliverReviewPrompt(composer: Element, input: Pick<AgentComposerSendPromptDetail, "text" | "requestId">): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const detail: AgentComposerSendPromptDetail = {
      ...input,
      onComplete: (error, result: AgentComposerDeliveryResult = "uncertain") => {
        clearTimeout(timer);
        if (error) reject(new BrowserDeliveryError(result === "failed" ? "failed" : "uncertain"));
        else resolve();
      },
    };
    const timer = setTimeout(() => reject(new BrowserDeliveryError("uncertain")), 60000);
    composer.dispatchEvent(new CustomEvent<AgentComposerSendPromptDetail>(agentComposerSendPromptEvent, { bubbles: true, detail }));
    if (detail.handled !== true) {
      clearTimeout(timer);
      reject(new BrowserDeliveryError("failed"));
    }
  });
}

export function createReviewSendController(Controller: WorkspaceClientControllerConstructor) {
  return class extends Controller {
    static targets = ["button", "preview", "feedback", "notDelivered", "error", "response"];
    static values = { workspaceId: String, key: String, repository: String };
    declare readonly element: HTMLElement;
    declare readonly workspaceIdValue: string;
    declare readonly keyValue: string;
    declare readonly repositoryValue: string;
    declare readonly buttonTarget: HTMLButtonElement;
    declare readonly previewTarget: HTMLElement;
    declare readonly feedbackTarget: HTMLElement;
    declare readonly notDeliveredTarget: HTMLInputElement;
    declare readonly hasErrorTarget: boolean;
    declare readonly errorTarget: HTMLElement;
    declare readonly responseTarget: HTMLElement;
    private busy = false;
    private dialog() { return this.previewTarget.querySelector<HTMLDialogElement>("dialog"); }
    private root() { return this.element.closest<HTMLElement>("[data-workspace-selected-agent]"); }
    private status(message: string) { if (this.hasErrorTarget) { this.errorTarget.textContent = message; this.errorTarget.hidden = false; } }
    private async post(operation: string, input: { agentId?: string; id?: string; status?: "queued" | "uncertain" | "failed"; confirmAbsent?: boolean }): Promise<{ response: Response; outbox?: BrowserOutbox }> {
      const operationId = crypto.randomUUID(), target = this.responseTarget;
      let response: Response;
      try {
        response = await fetch(`/workspaces/${encodeURIComponent(this.workspaceIdValue)}/changes/review-delivery/${operation}`, { method: "POST", headers: { Accept: "text/vnd.turbo-stream.html", "Content-Type": "application/json" }, body: JSON.stringify({ key: this.keyValue, repository: this.repositoryValue, operationId, ...input }) });
      } catch {
        throw new Error("The review service could not confirm this request. Check delivery before trying again.");
      }
      const body = await response.text();
      if (!response.ok) {
        const safe = response.status < 500 && body.length <= 500 ? body : "The review service could not complete this request. Check delivery before trying again.";
        throw new Error(safe);
      }
      let outbox: BrowserOutbox | undefined;
      let protocolError: Error | undefined;
      if (operation === "begin" && response.headers.get("x-kintsugi-review-delivery") === "browser") {
        try {
          const document = new DOMParser().parseFromString(body, "text/html");
          const value = [...document.querySelectorAll<HTMLTemplateElement>("turbo-stream template")]
            .map(template => template.content.querySelector<HTMLScriptElement>('script[data-review-send-target="outbox"]')?.textContent)
            .find((candidate): candidate is string => candidate !== null && candidate !== undefined);
          if (value === undefined) throw new Error("Missing delivery protocol");
          outbox = Value.Parse(browserOutboxSchema, JSON.parse(value));
        } catch { protocolError = new Error("Delivery status changed. Use Check delivery before trying again."); }
      }
      const waitForAppliedMarkup = operation !== "begin" && operation !== "ack";
      if (waitForAppliedMarkup) {
        await new Promise<void>((resolve, reject) => {
          const observer = new MutationObserver(() => {
            if (target.textContent !== operationId) return;
            observer.disconnect(); clearTimeout(timer); resolve();
          });
          const timer = setTimeout(() => { observer.disconnect(); reject(new Error("The view did not update. Refresh Changes and check delivery before trying again.")); }, 5000);
          observer.observe(target, { childList: true, subtree: true, characterData: true });
          window.Turbo!.renderStreamMessage(body);
        });
      } else window.Turbo!.renderStreamMessage(body);
      if (protocolError) throw protocolError;
      return { response, outbox };
    }
    private async run(operation: () => Promise<void>) {
      if (this.busy) return;
      const button = this.buttonTarget;
      this.busy = true; button.disabled = true; this.errorTarget.hidden = true;
      try { await operation(); }
      catch (error) { this.status(error instanceof Error ? error.message : String(error)); }
      finally { this.busy = false; button.disabled = false; }
    }
    async preview() {
      await this.run(async () => {
        const loading = this.element.closest('[data-controller~="changes-diff-endpoints"]')?.querySelector<HTMLElement>('[data-changes-diff-endpoints-target="loading"]');
        if (loading && !loading.hidden) throw new Error("Wait for the comparison to finish, then preview the comments.");
        const agentId = this.root()?.dataset.workspaceSelectedAgent;
        if (!agentId) throw new Error("Select an Agent before sending comments.");
        await this.post("prepare", { agentId }); this.dialog()?.showModal();
      });
    }
    cancel() { this.dialog()?.close(); }
    async confirm() {
      await this.run(async () => {
        const dialog = this.dialog(), id = dialog?.dataset.batchId;
        if (!id) throw new Error("Preview the comments before sending.");
        // Capture the confirmed recipient before any await; later tab switches do not retarget it.
        const selected = dialog.dataset.agentId;
        if (!selected) throw new Error("Preview the comments before sending.");
        const serverDelivery = dialog.dataset.serverDelivery === "true";
        const root = this.root();
        const pane = root?.querySelector<HTMLElement>(`[data-workspace-pane-role="agent"][data-workspace-pane-id="${CSS.escape(selected)}"]`);
        const findComposer = () => pane?.querySelector(".composer");
        dialog.close();
        const begun = await this.post("begin", { id });
        if (serverDelivery) {
          if (begun.response.headers.get("x-kintsugi-review-delivery") !== "server") throw new Error("Delivery status changed. Use Check delivery before trying again.");
          return;
        }
        const outbox = begun.outbox;
        if (!outbox || outbox.id !== id || outbox.agentId !== selected) throw new Error("The recipient changed. Use Check delivery before trying again.");
        let result: AgentComposerDeliveryResult = "queued";
        try {
          let composer = findComposer();
          if (!composer) {
            const preparation: WorkspaceAgentSurfacePreparationDetail = { agentId: selected };
            root?.dispatchEvent(new CustomEvent<WorkspaceAgentSurfacePreparationDetail>(workspaceAgentSurfacePreparationEvent, { bubbles: true, detail: preparation }));
            if (!preparation.ready) throw new BrowserDeliveryError("failed");
            await Promise.race([
              preparation.ready,
              new Promise<never>((_, reject) => setTimeout(() => reject(new BrowserDeliveryError("failed")), 10000)),
            ]);
            composer = findComposer();
          }
          if (!composer) throw new BrowserDeliveryError("failed");
          await deliverReviewPrompt(composer, { text: outbox.text, requestId: id });
        } catch (error) {
          result = error instanceof BrowserDeliveryError ? error.result : "uncertain";
        }
        // An acknowledgement failure is also uncertain, never an automatic retry.
        try { await this.post("ack", { id, status: result }); }
        catch { throw new Error("Delivery status could not be confirmed. Check the Agent before trying again."); }
        if (result === "failed") this.status("Not delivered. The selected Agent was unavailable; these comments can be sent again.");
        else if (result === "uncertain") this.status("Delivery is uncertain. Check the Agent before sending again.");
      });
    }
    async check(event: Event) {
      // SAFETY: Stimulus binds this action to the server-rendered delivery button.
      const id = (event.currentTarget as HTMLElement).dataset.batchId;
      await this.run(async () => { await this.post("check", { id }); this.dialog()?.showModal(); });
    }
    async markNotDelivered() {
      if (!this.notDeliveredTarget.reportValidity()) return;
      const id = this.dialog()?.dataset.batchId;
      await this.run(async () => { await this.post("not-delivered", { id, confirmAbsent: this.notDeliveredTarget.checked }); });
    }
  };
}
