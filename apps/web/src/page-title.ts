import { kintsugiName } from "@kintsugi/shared";

export function sectionPageTitle(section = "Workspaces"): string {
  return `${kintsugiName} - ${section}`;
}

export function settingsPageTitle(section?: string): string {
  return sectionPageTitle(section ? `Settings: ${section}` : "Settings");
}

export function workspacePageTitle(workspaceName?: string, agentName?: string): string {
  const workspace = workspaceName?.trim();
  if (!workspace) return sectionPageTitle();
  const agent = agentName?.trim();
  return agent ? `${workspace} - ${agent}` : sectionPageTitle(workspace);
}

const workSections = new Map([
  ["files", "Files"], ["terminal", "Terminal"], ["browser", "Browser"],
  ["desktop", "Desktop"], ["vscode", "VS Code"], ["changes", "Changes"],
  ["plan", "Plan"], ["saved-agent-plans", "Saved plans"], ["subagents", "Subagents"],
  ["office", "Office"], ["drawio", "Draw.io"],
]);

export function workViewPageTitle(key: string, office = false): string {
  return sectionPageTitle(office ? "Office" : workSections.get(key.split(":", 1)[0]!) ?? "Work views");
}
