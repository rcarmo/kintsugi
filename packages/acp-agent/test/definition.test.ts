import { expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpDefinitionStore, parseAcpDefinition } from "../src/server/definition.ts";

function form(command: string, args: string) {
  const definition = new FormData();
  definition.set("name", "Example");
  definition.set("command", command);
  definition.set("args", args);
  return definition;
}

test("a definition takes a Workspace executable and preserves literal arguments without shell expansion", async () => {
  expect(() => parseAcpDefinition(form("example --acp", "[]"))).toThrow("absolute Workspace executable path");
  expect(() => parseAcpDefinition(form("/work/example", '["--acp",3]'))).toThrow("at most 32 arguments");
  const definition = parseAcpDefinition(form("/work/example", '["--acp","two words","$HOME","a;b"]'));
  expect(definition.args).toEqual(["--acp", "two words", "$HOME", "a;b"]);
  const temp = await mkdtemp(join(tmpdir(), "kintsugi-acp-definition-"));
  try {
    const path = join(temp, "config.json");
    const store = createAcpDefinitionStore(path);
    expect(await store.read()).toBeUndefined();
    await store.save(definition);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await createAcpDefinitionStore(path).read()).toEqual(definition);
    await store.save();
    expect(await store.read()).toBeUndefined();
  } finally { await rm(temp, { recursive: true, force: true }); }
});
