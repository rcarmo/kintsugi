import { Controller } from "@hotwired/stimulus";
import { isCompactLayout, layoutPreferenceEvent, workspaceAgentSelectionEvent } from "@kintsugi/shared";
import { sectionPageTitle, settingsPageTitle, workspacePageTitle, workViewPageTitle } from "../page-title.ts";

const workPane = '[data-workspace-pane-role="work"][data-workspace-logically-visible="true"]';
const observedTitleNodes = '[data-controller~="app-settings"], [data-controller~="template-settings"], [data-agent-title], [data-title-section], dialog';
const titleAttributes = ["data-workspace-title", "data-agent-title", "data-workspace-selected-agent", "data-phone-destination", "data-title-section", "data-app-settings-title", "open"];

/** Follow the last interaction in the visible Workspace, unless a top-level panel owns the page. */
export class BrowserTitleController extends Controller<HTMLElement> {
  private frame?: number;
  private initial?: { path: string; title: string; workKey: string | null };
  private settingsFocus?: { panel: HTMLElement; section: string };
  private shownWorkspace?: string;
  private keyboardFocus = false;
  private last?: { workspace: string; pane: "agent" | "work" };
  private readonly events = ["kintsugi:title-destination", "kintsugi:workspace-pane-changed", "kintsugi:workspace-pane-visible", "kintsugi:workspace-pane-hidden", "kintsugi:mobile-workspace-pane-changed", workspaceAgentSelectionEvent, layoutPreferenceEvent, "turbo:frame-load", "turbo:render"];
  private readonly observer = new MutationObserver(records => {
    if (records.some(record => record.type === "attributes" || [...record.addedNodes, ...record.removedNodes].some(node =>
      node instanceof Element && (node.matches(observedTitleNodes) || node.querySelector(observedTitleNodes))))) this.schedule();
  });

  connect(): void {
    for (const name of this.events) document.addEventListener(name, this.surfaceChanged);
    for (const name of ["focusin", "pointerdown"]) document.addEventListener(name, this.interaction, true);
    document.addEventListener("keydown", this.keyboardNavigation, true);
    window.addEventListener("blur", this.iframeFocus);
    window.addEventListener("popstate", this.historyChanged);
    this.initial = { path: location.pathname, title: document.title, workKey: new URL(location.href).searchParams.get("workView") };
    this.observer.observe(this.element, { childList: true, subtree: true, attributes: true, attributeFilter: titleAttributes });
    this.update();
  }

  disconnect(): void {
    for (const name of this.events) document.removeEventListener(name, this.surfaceChanged);
    for (const name of ["focusin", "pointerdown"]) document.removeEventListener(name, this.interaction, true);
    document.removeEventListener("keydown", this.keyboardNavigation, true);
    window.removeEventListener("blur", this.iframeFocus);
    window.removeEventListener("popstate", this.historyChanged);
    this.observer.disconnect();
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
  }

  private readonly historyChanged = (): void => { this.last = undefined; this.initial = undefined; this.schedule(); };
  private readonly surfaceChanged = (event: Event): void => {
    if (event.type === "kintsugi:title-destination" && event instanceof CustomEvent && event.target instanceof HTMLElement && event.target.closest(".workspace-detail-mount.visible")) {
      const pane = event.detail;
      const workspace = event.target.closest<HTMLElement>(".workspace-detail-mount")?.dataset.workspaceId;
      if (workspace && (pane === "agent" || pane === "work")) this.last = { workspace, pane };
    }
    this.schedule();
  };
  private readonly iframeFocus = (): void => this.schedule();
  private readonly keyboardNavigation = (event: KeyboardEvent): void => {
    if (event.key !== "Tab") return;
    this.keyboardFocus = true;
    requestAnimationFrame(() => { this.keyboardFocus = false; });
  };
  private readonly interaction = (event: Event): void => {
    if (event.target instanceof Element && (event.type === "pointerdown" || this.keyboardFocus || event.target.closest('[data-controller~="app-settings"]'))) this.recordFocus(event.target);
  };
  private recordFocus(target: Element): void {
    const panel = target.closest<HTMLElement>('[data-controller~="app-settings"]');
    if (panel) {
      const section = target.closest<HTMLElement>("[data-settings-section-title]")?.dataset.settingsSectionTitle;
      if (section) this.settingsFocus = { panel, section };
      this.schedule();
      return;
    }
    if (target.closest('[data-controller~="template-settings"]')) return;
    if (target.closest("dialog")) return;
    const mount = target.closest<HTMLElement>(".workspace-detail-mount.visible");
    if (!mount?.dataset.workspaceId) return;
    const pane = target.closest("[data-workspace-pane-role]");
    const role = pane?.getAttribute("data-workspace-pane-role")
      ?? (target.closest("button[data-agent-id]") ? "agent" : target.closest("button[data-work-view-key]") ? "work" : undefined);
    if (role !== "agent" && role !== "work") return;
    if (this.last?.workspace === mount.dataset.workspaceId && this.last.pane === role) return;
    this.last = { workspace: mount.dataset.workspaceId, pane: role };
    this.schedule();
  }
  private readonly schedule = (): void => {
    if (this.frame !== undefined) return;
    this.frame = requestAnimationFrame(() => { this.frame = undefined; if (this.element.isConnected) this.update(); });
  };

  private resolve(): string {
    if (document.querySelector("dialog#models_dialog[open]")) return sectionPageTitle("Models");
    if (document.querySelector("#launch_composer dialog[open]")) return sectionPageTitle("New workspace");
    const settings = document.querySelector<HTMLElement>('[data-controller~="app-settings"]');
    if (settings) {
      const focused = settings.contains(document.activeElement) ? document.activeElement?.closest<HTMLElement>("[data-settings-section-title]") : undefined;
      const section = focused?.dataset.settingsSectionTitle || (this.settingsFocus?.panel === settings ? this.settingsFocus.section : undefined) || settings.querySelector<HTMLElement>("[data-app-settings-title]")?.dataset.appSettingsTitle;
      return section === "Host" ? sectionPageTitle("Host") : settingsPageTitle(section || undefined);
    }
    this.settingsFocus = undefined;
    if (document.querySelector('[data-controller~="template-settings"], dialog#workspace-template-editor-modal[open]')) return sectionPageTitle("Workspace template");
    const pageSection = this.element.querySelector<HTMLElement>("[data-title-section]")?.dataset.titleSection;
    if (pageSection) return sectionPageTitle(pageSection);

    const mount = document.querySelector<HTMLElement>(".workspace-detail-mount.visible");
    if (!mount) { this.last = undefined; this.shownWorkspace = undefined; return sectionPageTitle(); }
    if (isCompactLayout() && mount.closest(".is-mobile-workspace-pane-open")) return sectionPageTitle();
    const id = mount.dataset.workspaceId!;
    if (this.shownWorkspace !== id && this.last?.workspace !== id) this.last = undefined;
    this.shownWorkspace = id;
    const presentation = mount.querySelector<HTMLElement>(".fixed-workspace-presentation");
    const row = document.querySelector<HTMLElement>(`[data-workspace-entry-id="${CSS.escape(id)}"]`);
    const workspace = row?.dataset.workspaceTitle ?? presentation?.dataset.workspaceTitle;
    if (!presentation && this.initial?.path === `/workspaces/${encodeURIComponent(id)}`) return this.initial.title;
    const work = presentation?.querySelector<HTMLElement>(workPane);
    if (this.initial?.workKey && this.initial.workKey === work?.dataset.workspacePaneId) {
      this.last ??= { workspace: id, pane: "work" };
    }
    if (presentation) this.initial = undefined;
    const agent = presentation?.dataset.workspaceSelectedAgent;
    const hasVisibleAgent = Boolean(presentation?.querySelector('[data-workspace-pane-role="agent"][data-workspace-logically-visible="true"]'));
    const preferWork = this.last?.workspace === id ? this.last.pane === "work" : presentation?.dataset.phoneDestination?.startsWith("work:");
    if (work && (preferWork || !hasVisibleAgent)) return workViewPageTitle(work.dataset.workspacePaneId!, Boolean(work.querySelector('.office-pane, .office-empty')));
    const name = agent ? presentation?.querySelector<HTMLElement>(`[data-agent-id="${CSS.escape(agent)}"][data-agent-title]`)?.dataset.agentTitle : undefined;
    return workspacePageTitle(workspace, name);
  }

  private update(): void {
    if (document.activeElement instanceof HTMLIFrameElement) this.recordFocus(document.activeElement);
    const title = this.resolve();
    if (document.title !== title) document.title = title;
  }
}
