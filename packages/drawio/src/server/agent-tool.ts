import type { WorkspacePresenterDefinition } from "@kintsugi/agent/server/tools";
import { invalidArguments } from "@kintsugi/core";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { diagramPath } from "./paths.ts";
import { findOrCreateView } from "./state.ts";

interface DrawioPresenterDeps {
  readFile(workspaceId: string, path: string): Promise<{ writable: boolean }>;
  present(workspaceId: string, reference: { type: "drawio"; id: string }): Promise<void>;
}

const pathSchema = Type.String({ minLength: 1, maxLength: 4096, description: "Path to an existing .drawio or .xml diagram inside /work." });

export function createDrawioPresenter(workspaceId: string, deps: DrawioPresenterDeps): WorkspacePresenterDefinition<{ kind: "drawio"; path: string }> {
  return {
    kind: "drawio",
    description: "Open an existing diagram in the native Draw.io Work view. Use this instead of the Browser view for Draw.io files.",
    parameters: { path: pathSchema },
    async execute(_toolCallId, params) {
      if (!Value.Check(pathSchema, params.path)) throw invalidArguments("Provide a path to an existing Draw.io diagram inside /work");
      const path = diagramPath(params.path);
      if (!(await deps.readFile(workspaceId, path)).writable) throw invalidArguments("This diagram is read-only. Open it in Files to inspect its source.");
      const view = findOrCreateView(workspaceId, path);
      const workView = { type: "drawio" as const, id: view.id };
      await deps.present(workspaceId, workView);
      return { content: [{ type: "text", text: `Draw.io view opened for ${path}` }], details: { workView, path } };
    },
  };
}
