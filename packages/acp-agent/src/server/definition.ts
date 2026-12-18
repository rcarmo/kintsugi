import { createKeyedOperationQueue, getKintsugiRuntimeContext, invalidArguments, isJsonObject, kintsugiDataPath, readTextIfExists, writeJsonAtomic } from "@kintsugi/core";
import { getWorkspaceInit } from "@kintsugi/workspace";
import { listWorkspaceTemplates } from "@kintsugi/workspace-templates";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";

const configId = Type.String({ pattern: "^[a-zA-Z0-9_-]{1,128}$" });
const envSchema = Type.Record(Type.String({ pattern: "^[A-Za-z_][A-Za-z0-9_]{0,127}$" }), Type.String({ maxLength: 2048, pattern: "^[^\\x00]*$" }), { maxProperties: 32 });
export const acpDefinitionSchema = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 80, pattern: "^[^\\x00-\\x1f\\x7f]+$" }),
  command: Type.String({ minLength: 2, maxLength: 1024, pattern: "^/[^\\x00-\\x1f\\x7f]+$" }),
  args: Type.Array(Type.String({ maxLength: 2048, pattern: "^[^\\x00]*$" }), { maxItems: 32 }),
  env: Type.Optional(envSchema),
  icon: Type.Optional(Type.Union([Type.Literal("terminal"), Type.Literal("code")])),
  templateId: Type.Optional(configId),
  installScript: Type.Optional(Type.String({ maxLength: 8192, pattern: "^[^\\x00]*$" })),
  workspaceMcp: Type.Optional(Type.Boolean()),
  fileAccess: Type.Optional(Type.Boolean()),
  terminalAccess: Type.Optional(Type.Boolean()),
  persistentApprovals: Type.Optional(Type.Boolean()),
});
export type AcpDefinition = Static<typeof acpDefinitionSchema>;
const savedDefinitionSchema = Type.Intersect([acpDefinitionSchema, Type.Object({ id: configId })]);
export type SavedAcpDefinition = Static<typeof savedDefinitionSchema>;
const fileSchema = Type.Object({ definitions: Type.Array(savedDefinitionSchema, { maxItems: 32 }) });
const previousFileSchema = Type.Object({ definition: Type.Optional(acpDefinitionSchema) }, { additionalProperties: false });
const serialize = createKeyedOperationQueue();

export function createAcpDefinitionStore(path: string) {
  async function list(): Promise<SavedAcpDefinition[]> {
    const saved = await readTextIfExists(path);
    if (saved === undefined) return [];
    const json: unknown = JSON.parse(saved);
    if (isJsonObject(json) && "definitions" in json) return Value.Parse(fileSchema, json).definitions;
    const previous = Value.Parse(previousFileSchema, json).definition;
    return previous ? [{ ...previous, id: "default" }] : [];
  }
  async function write(definitions: SavedAcpDefinition[]) {
    await writeJsonAtomic(path, Value.Parse(fileSchema, { definitions }), { mode: 0o600 });
  }
  return {
    list,
    save(definition: AcpDefinition, id?: string) {
      return serialize(path, async () => {
        const definitions = await list();
        if (id && !definitions.some(item => item.id === id)) throw invalidArguments("This ACP definition no longer exists");
        if (!id && definitions.length >= 32) throw invalidArguments("Remove an ACP definition before adding another");
        const entry = { ...definition, id: id ?? crypto.randomUUID() };
        await write(id ? definitions.map(item => item.id === id ? entry : item) : [...definitions, entry]);
        return entry;
      });
    },
    remove(id: string) {
      return serialize(path, async () => write((await list()).filter(item => item.id !== id)));
    },
  };
}

export function acpDefinitions() {
  return createAcpDefinitionStore(kintsugiDataPath(getKintsugiRuntimeContext(), "acp-agent.json"));
}

export function selectAcpDefinition(definitions: readonly SavedAcpDefinition[], templateId?: string, preferred?: string): SavedAcpDefinition {
  const allowed = definitions.filter(item => !item.templateId || item.templateId === templateId);
  const definition = preferred ? allowed.find(item => item.id === preferred) : allowed.find(item => item.templateId) ?? allowed[0];
  if (!definition) throw invalidArguments("No matching ACP definition. Configure one for this Workspace in Settings → ACP agents.");
  return definition;
}

export async function definitionForWorkspace(workspaceId: string, preferred?: string) {
  const init = await getWorkspaceInit(workspaceId);
  return selectAcpDefinition(await acpDefinitions().list(), init?.type === "project.git" ? init.projectId : undefined, preferred);
}

export async function requireAcpSetup(): Promise<void> {
  if (!(await acpDefinitions().list()).length) throw invalidArguments("Configure an ACP executable in Settings → ACP agents first");
}

function formJson<Schema extends TSchema>(form: FormData, key: string, fallback: string, schema: Schema): Static<Schema> {
  const text = form.get(key) ?? "";
  if (!Value.Check(Type.String({ maxLength: 8192 }), text)) throw invalidArguments(`Invalid ACP ${key}`);
  let decoded: unknown;
  try { decoded = JSON.parse(text || fallback); }
  catch { throw invalidArguments(`Invalid ACP ${key}: enter valid JSON`); }
  if (!Value.Check(schema, decoded)) throw invalidArguments(`Invalid ACP ${key}`);
  return decoded;
}

export function parseAcpDefinition(form: FormData): AcpDefinition {
  const definition = {
    name: form.get("name"), command: form.get("command"), args: formJson(form, "args", "[]", acpDefinitionSchema.properties.args), env: formJson(form, "env", "{}", envSchema),
    icon: form.get("icon") || undefined, templateId: form.get("templateId") || undefined, installScript: form.get("installScript") || undefined,
    fileAccess: form.get("fileAccess") === "on", terminalAccess: form.get("terminalAccess") === "on",
    workspaceMcp: form.get("workspaceMcp") === "on", persistentApprovals: form.get("persistentApprovals") === "on",
  };
  if (!Value.Check(acpDefinitionSchema, definition) || !definition.name.trim()) {
    throw invalidArguments("Enter a name, an absolute Workspace executable path and valid arguments/environment");
  }
  return { ...definition, name: definition.name.trim() };
}

export async function validateAcpTemplate(definition: AcpDefinition): Promise<void> {
  if (!definition.templateId) return;
  const { workspaceTemplates } = await listWorkspaceTemplates();
  if (!workspaceTemplates.some(template => template.id === definition.templateId)) throw invalidArguments("This Workspace template no longer exists");
}
