import { handleTurnNotification } from "@kintsugi/builtin-agent/server/native-notifications";
import { invalidArguments } from "@kintsugi/core";
import { createNativeAgentRoutes, type NativeAgents } from "@kintsugi/native-agent/server";
import { turboStreamResponse } from "@kintsugi/shared";
import { rendering, routeSegment } from "./render.ts";
import type { GenericAcpRuntime } from "./runtime.ts";

export function genericAcpRoutes(agents: NativeAgents<GenericAcpRuntime>) {
  const native = createNativeAgentRoutes(agents, rendering, {
    unknownCommand: "This ACP agent does not expose custom commands here yet",
    parseCommand: () => undefined,
    async runCommand() { throw invalidArguments("Unknown ACP command"); },
    renderCommandDialog: () => "",
    promptText: runtime => runtime.transcript.items.flatMap(item => item.type === "user" ? [item.text] : []).join("\n"),
    delivered: (runtime, requestId) => runtime.delivered(requestId),
    isHarnessCommand: (runtime, text) => runtime.isHarnessCommand(text),
    sessionImage: () => new Response(null, { status: 404 }),
  });
  const controls = new RegExp(`^/workspaces/([^/]+)/${routeSegment}/([^/]+)/(install|authenticate|configuration|notification)$`);
  const path = new RegExp(`^/workspaces/([^/]+)/${routeSegment}/([^/]+)/approvals/([0-9a-f-]{36})$`);
  return async (request: Request, url: URL) => {
    const control = controls.exec(url.pathname);
    if (control) {
      if (request.method !== "POST" && (control[3] !== "notification" || request.method !== "GET")) return new Response(null, { status: 405, headers: { Allow: "POST" } });
      const runtime = await agents.ready(decodeURIComponent(control[1]!), decodeURIComponent(control[2]!));
      if (control[3] === "notification") return handleTurnNotification(request, rendering.renderContext(runtime), () => runtime.isTurnRunning, true);
      const form = await request.formData();
      if (control[3] === "install") await runtime.install(request.signal);
      else if (control[3] === "authenticate") await runtime.authenticate(String(form.get("id") ?? ""));
      else await runtime.changeOption(String(form.get("kind") ?? ""), String(form.get("id") ?? ""), String(form.get("value") ?? ""));
      return turboStreamResponse("");
    }
    const match = path.exec(url.pathname);
    if (!match) return native(request, url);
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    const [, encodedWorkspace, encodedAgent, id] = match;
    const workspaceId = decodeURIComponent(encodedWorkspace!);
    const agentId = decodeURIComponent(encodedAgent!);
    const choice = (await request.formData()).get("choice");
    if (choice !== "dismiss" && !/^(?:0|[1-9][0-9]{0,2})$/.test(String(choice))) throw invalidArguments("Choose an offered ACP permission option");
    const runtime = await agents.ready(workspaceId, agentId);
    const current = runtime.approvals.views.find(approval => approval.id === id);
    const option = current && choice !== "dismiss" ? current.options[Number(choice)] : undefined;
    if (!current || (choice !== "dismiss" && !option) || !runtime.approvals.decide(id!, option?.optionId)) {
      return new Response("This ACP permission request is no longer available", { status: 409 });
    }
    return turboStreamResponse("");
  };
}
