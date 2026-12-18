import { getKintsugiRuntimeContext, invalidArguments, kintsugiDataPath, readTextIfExists, writeJsonAtomic } from "@kintsugi/core";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

export const acpDefinitionSchema = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 80, pattern: "^[^\\x00-\\x1f\\x7f]+$" }),
  command: Type.String({ minLength: 2, maxLength: 1024, pattern: "^/[^\\x00-\\x1f\\x7f]+$" }),
  args: Type.Array(Type.String({ maxLength: 2048, pattern: "^[^\\x00]*$" }), { maxItems: 32 }),
});
export type AcpDefinition = Static<typeof acpDefinitionSchema>;
const definitionFileSchema = Type.Object({ definition: Type.Optional(acpDefinitionSchema) });

export function createAcpDefinitionStore(path: string) {
  return {
    async read(): Promise<AcpDefinition | undefined> {
      const saved = await readTextIfExists(path);
      return saved === undefined ? undefined : Value.Parse(definitionFileSchema, JSON.parse(saved)).definition;
    },
    async save(definition?: AcpDefinition) {
      await writeJsonAtomic(path, Value.Parse(definitionFileSchema, definition ? { definition } : {}), { mode: 0o600 });
    },
  };
}

export function acpDefinitions() {
  return createAcpDefinitionStore(kintsugiDataPath(getKintsugiRuntimeContext(), "acp-agent.json"));
}

export async function requireAcpDefinition(): Promise<AcpDefinition> {
  const definition = await acpDefinitions().read();
  if (!definition) throw invalidArguments("Configure an ACP executable in Settings → ACP agent first");
  return definition;
}

export function parseAcpDefinition(form: FormData): AcpDefinition {
  const name = form.get("name");
  const command = form.get("command");
  const argumentsText = form.get("args");
  if (!Value.Check(Type.String({ maxLength: 8192 }), argumentsText)) throw invalidArguments("Enter arguments as a JSON array of strings");
  let args: unknown;
  try { args = JSON.parse(argumentsText || "[]"); }
  catch { throw invalidArguments("Enter arguments as a JSON array of strings"); }
  const definition = { name, command, args };
  if (!Value.Check(acpDefinitionSchema, definition) || !definition.name.trim() || !definition.command.trim().startsWith("/")) {
    throw invalidArguments("Enter a name, an absolute Workspace executable path and at most 32 arguments");
  }
  return { ...definition, name: definition.name.trim() };
}
