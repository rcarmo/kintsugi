import { disclosureHtml } from "@kintsugi/design-system/disclosure";
import { Icons } from "@kintsugi/design-system/icons";
import { escapeHtml } from "@kintsugi/shared";
import { ids, type AgentRenderContext } from "./render-context.ts";
import type { AgentToolPresentation } from "./tool-presentations.ts";
import type { ToolView } from "./transcript.ts";

export type AgentStepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

export interface AgentStep {
  title: string;
  status: AgentStepStatus;
}

export function isAgentStepsFinished(steps: readonly AgentStep[]): boolean {
  return steps.length > 0 && steps.every(step => step.status === "done" || step.status === "skipped" || step.status === "failed");
}

function summarizeSteps(steps: readonly AgentStep[]) {
  let done = 0;
  let failed = 0;
  let skipped = 0;
  let activeCount = 0;
  let active: AgentStep | undefined;
  let firstPending: AgentStep | undefined;
  for (const step of steps) {
    if (step.status === "done") done++;
    else if (step.status === "failed") failed++;
    else if (step.status === "skipped") skipped++;
    else if (step.status === "in_progress") {
      if (!active) active = step;
      activeCount++;
    } else if (!firstPending) {
      firstPending = step;
    }
  }
  const counts = [
    `${done}/${steps.length} done`,
    failed ? `${failed} failed` : "",
    skipped ? `${skipped} skipped` : "",
  ].filter(Boolean).join(" · ");
  const activeLabel = active
    ? (activeCount > 1 ? `${active.title} (+${activeCount - 1})` : active.title)
    : undefined;
  return { failed, active, activeLabel, firstPending, counts, finished: steps.length > 0 && !active && !firstPending };
}

function stepItemHtml(step: AgentStep, live: boolean): string {
  let attrs = "";
  let marker = "";
  switch (step.status) {
    case "done":
      attrs = ' role="checkbox" aria-checked="true"';
      marker = Icons.Check;
      break;
    case "in_progress":
      attrs = live ? ' aria-busy="true"' : ' data-status="paused"';
      break;
    case "failed":
      attrs = ' data-status="failed"';
      marker = Icons.Close;
      break;
    case "skipped":
      attrs = ' data-status="skipped"';
      break;
    case "pending":
      break;
  }
  return `<li class="status-list__item"${attrs}><span class="status-list__marker">${marker}</span><span>${escapeHtml(step.title)}</span></li>`;
}

function renderAgentStepList(steps: readonly AgentStep[], live: boolean): string {
  return `<ol class="status-list status-list--compact agent-steps-list">${steps.map(step => stepItemHtml(step, live)).join("")}</ol>`;
}

export function createAgentStepsToolPresentation(parse: (tool: ToolView) => readonly AgentStep[] | undefined): AgentToolPresentation {
  return {
    summary(tool) {
      const steps = parse(tool);
      if (!steps) return undefined;
      if (!steps.length) return "0 steps";
      const summary = summarizeSteps(steps);
      return summary.activeLabel ? `${summary.counts} · ${summary.activeLabel}` : summary.counts;
    },
    detail(_ctx, tool) {
      if (tool.status === "error") return undefined;
      const steps = parse(tool);
      if (!steps) return undefined;
      return `<div class="agent-tool-detail"><div class="agent-steps-tool-detail">${renderAgentStepList(steps, false)}</div></div>`;
    },
  };
}

export function renderAgentSteps(ctx: AgentRenderContext, steps: readonly AgentStep[], live: boolean): string {
  if (!steps.length) return "";
  const summary = summarizeSteps(steps);
  const labelText = summary.activeLabel ?? summary.firstPending?.title ?? "Steps";
  const dotClass = summary.active
    ? `status-dot running${live ? "" : " static"}`
    : summary.failed > 0
      ? "status-dot danger"
      : summary.finished
        ? "status-dot success"
        : "status-dot";
  return disclosureHtml({
    element: { id: ids.stepsList(ctx) },
    summary: {
      kind: "compact",
      width: "fill",
      leadingHtml: `<span class="${dotClass}" aria-hidden="true"></span>`,
      label: { kind: "text", text: labelText },
      trailingHtml: `<span class="agent-steps-meta">${escapeHtml(summary.counts)}</span>`,
    },
    bodyHtml: renderAgentStepList(steps, live),
  });
}
