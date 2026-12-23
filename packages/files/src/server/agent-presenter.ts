import type { WorkspacePresenterDefinition } from "@kintsugi/agent/server/tools";
import { invalidArguments } from "@kintsugi/core";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { requestedEditableFilePath } from "./editable-file.ts";
import { openOfficeView } from "./office.ts";
import { defaultFilesViewId, listFilesViews, setFilesViewFile, type FilesWorkViewReference } from "./state.ts";

interface FilePresenterDeps {
  existingFiles(workspaceId: string, paths: string[]): Promise<string[]>;
  present(workspaceId: string, reference: FilesWorkViewReference): Promise<void>;
}

const pathSchema = Type.String({ minLength: 1, maxLength: 4096, description: "Path to an existing file in the workspace (relative paths start in /work)." });
type Kind = "file" | "files" | "office";

export function createFilePresenter(workspaceId: string, kind: Kind, deps: FilePresenterDeps): WorkspacePresenterDefinition<{ kind: Kind; path?: string }> {
  const description = kind === "office" ? "Open an existing document, spreadsheet, or presentation in the read-only Office Work view."
    : kind === "files" ? "Open the workspace’s Files pane. Optionally pass a path to select a file."
    : "Open an existing workspace file in the Files pane. Supports text, images, and binary files that Files can preview or download.";
  return {
    kind, description, parameters: { path: pathSchema },
    async execute(_toolCallId, params) {
      let workView: FilesWorkViewReference;
      let path: string | undefined;
      if (kind === "files" && params.path === undefined) {
        listFilesViews(workspaceId);
        workView = { type: "files", id: defaultFilesViewId };
      } else {
        if (!Value.Check(pathSchema, params.path) || !params.path.trim() || params.path.includes("\0")) throw invalidArguments("Provide a path to an existing workspace file");
        path = requestedEditableFilePath(params.path);
        if (!(await deps.existingFiles(workspaceId, [path])).includes(path)) throw invalidArguments(`File is missing or unreadable: ${path}`);
        if (kind === "office") workView = openOfficeView(workspaceId, path);
        else {
          const view = listFilesViews(workspaceId).find(candidate => !candidate.viewer && candidate.path === path);
          workView = { type: "files", id: view?.id ?? defaultFilesViewId };
          if (!view) setFilesViewFile(workspaceId, workView.id, path);
        }
      }
      await deps.present(workspaceId, workView);
      const pane = kind === "office" ? "Office" : "Files";
      return { content: [{ type: "text", text: path ? `Opened ${path} in ${pane}.` : "Files pane opened." }], details: { workView, path } };
    },
  };
}
