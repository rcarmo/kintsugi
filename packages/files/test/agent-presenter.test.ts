import { afterEach, expect, test } from "bun:test";
import { createFilePresenter } from "../src/server/agent-presenter.ts";
import { defaultFilesViewId, deleteFilesViewState, filesView, listFilesViews } from "../src/server/state.ts";

const id = `file-presenter-${crypto.randomUUID()}`;
afterEach(() => deleteFilesViewState(id));

test("present file selects a readable binary in Files and keeps its navigation history", async () => {
  const calls: string[] = [];
  const presenter = createFilePresenter(id, "file", {
    async existingFiles(workspaceId, paths) {
      expect(workspaceId).toBe(id);
      return paths;
    },
    async present(workspaceId, reference) {
      expect(workspaceId).toBe(id);
      expect(reference.type).toBe("files");
      calls.push(reference.id);
    },
  });
  await presenter.execute("first", { kind: "file", path: "report.bin" });
  await presenter.execute("repeat", { kind: "file", path: "/work/report.bin" });
  await presenter.execute("next", { kind: "file", path: "next.png" });
  expect(calls).toEqual([defaultFilesViewId, defaultFilesViewId, defaultFilesViewId]);
  expect(listFilesViews(id)).toHaveLength(1);
  expect(filesView(id, defaultFilesViewId)).toMatchObject({ path: "/work/next.png", back: ["/work/report.bin"] });
});

test("present office reuses the read-only Office tab and rejects unsupported or missing files", async () => {
  const presenter = createFilePresenter(id, "office", {
    async existingFiles(_workspaceId, paths) { return paths.filter(path => !path.endsWith("missing.xlsx")); },
    async present(workspaceId, reference) {
      expect(filesView(workspaceId, reference.id)).toMatchObject({ viewer: "office", path: "/work/report.xlsx" });
    },
  });
  const first = await presenter.execute("first", { kind: "office", path: "report.xlsx" });
  expect((await presenter.execute("repeat", { kind: "office", path: "/work/report.xlsx" })).details).toEqual(first.details);
  await expect(presenter.execute("no-path", { kind: "office" })).rejects.toThrow("Provide a path");
  await expect(presenter.execute("missing", { kind: "office", path: "/work/missing.xlsx" })).rejects.toThrow("missing or unreadable");
  await expect(presenter.execute("unsupported", { kind: "office", path: "/work/report.doc" })).rejects.toThrow("cannot be previewed");
  expect(listFilesViews(id).filter(view => view.viewer === "office")).toHaveLength(1);
});

test("present files can show the default Files pane without selecting a file", async () => {
  const presenter = createFilePresenter(id, "files", {
    async existingFiles() { throw new Error("No file lookup expected"); },
    async present(workspaceId, reference) {
      expect(workspaceId).toBe(id);
      expect(reference).toEqual({ type: "files", id: defaultFilesViewId });
    },
  });
  await presenter.execute("show", { kind: "files" });
  expect(listFilesViews(id)).toEqual([{ id: defaultFilesViewId }]);
});
