import { afterEach, expect, test } from "bun:test";
import { createDrawioPresenter } from "../src/server/agent-tool.ts";
import { views } from "../src/server/state.ts";

const workspaceIds: string[] = [];
function workspaceId(): string {
  const id = `drawio-present-${crypto.randomUUID()}`;
  workspaceIds.push(id);
  return id;
}
afterEach(() => { for (const id of workspaceIds.splice(0)) views.delete(id); });

test("present drawio selects a native work view and reuses the same diagram tab", async () => {
  const id = workspaceId();
  const other = workspaceId();
  const calls: string[] = [];
  const presenter = createDrawioPresenter(id, {
    async readFile(workspaceId, path) {
      calls.push(`${workspaceId}:${path}`);
      return { writable: true };
    },
    async present(workspaceId, reference) {
      expect(workspaceId).toBe(id);
      expect(reference.type).toBe("drawio");
      expect(views.read(id)[0]?.id).toBe(reference.id);
    },
  });
  const first = await presenter.execute("first", { kind: "drawio", path: "diagram.drawio" });
  const second = await presenter.execute("second", { kind: "drawio", path: "/work/diagram.drawio" });
  expect(first.details).toEqual(second.details);
  expect(first.content[0]?.text).toBe("Draw.io view opened for /work/diagram.drawio");
  expect(calls).toEqual([`${id}:/work/diagram.drawio`, `${id}:/work/diagram.drawio`]);
  expect(views.read(id)).toHaveLength(1);
  expect(views.read(other)).toEqual([]);
});

test("present drawio rejects unsupported or unavailable diagrams without creating a tab", async () => {
  const id = workspaceId();
  const paths: string[] = [];
  const presenter = createDrawioPresenter(id, {
    async readFile(_workspaceId, path) {
      paths.push(path);
      if (path === "/work/missing.drawio") throw new Error("File not found");
      return { writable: false };
    },
    async present() { throw new Error("An unavailable file must not be presented"); },
  });
  for (const path of ["", "../private.drawio", "/etc/private.xml", "diagram.png"]) {
    await expect(presenter.execute("call", { kind: "drawio", path })).rejects.toThrow();
  }
  expect(paths).toEqual([]);
  await expect(presenter.execute("missing", { kind: "drawio", path: "missing.drawio" })).rejects.toThrow("File not found");
  await expect(presenter.execute("read-only", { kind: "drawio", path: "read-only.xml" })).rejects.toThrow("read-only");
  expect(views.read(id)).toEqual([]);
});
