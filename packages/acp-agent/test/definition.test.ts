import { expect, test } from "bun:test";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpDefinitionStore, parseAcpDefinition, selectAcpDefinition } from "../src/server/definition.ts";

function form(command: string, args: string) {
  const definition = new FormData();
  definition.set("name", "Example");
  definition.set("command", command);
  definition.set("args", args);
  return definition;
}

test("a definition takes a Workspace executable and preserves literal arguments without shell expansion", async () => {
  expect(() => parseAcpDefinition(form("example --acp", "[]"))).toThrow("absolute Workspace executable path");
  expect(() => parseAcpDefinition(form("/work/example", '["--acp",3]'))).toThrow("Invalid ACP args");
  const definition = parseAcpDefinition(form("/work/example", '["--acp","two words","$HOME","a;b"]'));
  expect(definition.args).toEqual(["--acp", "two words", "$HOME", "a;b"]);
  const temp = await mkdtemp(join(tmpdir(), "kintsugi-acp-definition-"));
  try {
    const path = join(temp, "config.json");
    const store = createAcpDefinitionStore(path);
    expect(await store.list()).toEqual([]);
    const saved = await store.save(definition);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await createAcpDefinitionStore(path).list()).toEqual([saved]);
    await store.remove(saved.id);
    expect(await store.list()).toEqual([]);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test("lists multiple definitions, migrates the former singleton, and respects Workspace scope", async () => {
  const temp = await mkdtemp(join(tmpdir(), "kintsugi-acp-definitions-"));
  try {
    const path = join(temp, "config.json");
    const base = { name: "Global", command: "/work/example", args: [] };
    await writeFile(path, JSON.stringify({ definition: base }));
    const store = createAcpDefinitionStore(path);
    expect(await store.list()).toEqual([{ ...base, id: "default" }]);
    const scoped = await store.save({ ...base, name: "Only on A", templateId: "template-a" });
    const other = await store.save({ ...base, name: "Another global" });
    const list = await store.list();
    expect(selectAcpDefinition(list).id).toBe("default");
    expect(selectAcpDefinition(list, "template-a")).toEqual(scoped);
    expect(selectAcpDefinition(list, "template-a", other.id)).toEqual(other);
    expect(() => selectAcpDefinition(list, "template-b", scoped.id)).toThrow("No matching ACP definition");
    expect((await store.save({ ...base, name: "Renamed" }, other.id)).id).toBe(other.id);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
