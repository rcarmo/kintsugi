import { createWorkspaceMetadataState } from "@kintsugi/workspace";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { defineWorkspaceTool } from "./workspace-tool.ts";

const rowSchema = Type.Object({
  agentId: Type.String(), title: Type.String(),
  role: Type.Union([Type.Literal("user"), Type.Literal("assistant"), Type.Literal("tool")]),
  text: Type.String({ maxLength: 12_000 }),
});
export type NativeHistoryRow = Static<typeof rowSchema>;
const schema = Type.Array(rowSchema, { maxItems: 300 });

export function createNativeHistoryStore(dataDir?: string) {
  const state = createWorkspaceMetadataState("native-history.json", value => Value.Parse(schema, value), () => [], { dataDir });
  return {
    record(workspaceId: string, rows: NativeHistoryRow[]) {
      state.write(workspaceId, [...state.read(workspaceId), ...rows].slice(-300));
    },
    search(workspaceId: string, query: string, agentId?: string) {
      const needle = query.trim().toLowerCase();
      if (!needle) return [];
      return state.read(workspaceId).toReversed().flatMap(row => {
        if (agentId && agentId !== row.agentId) return [];
        const offset = row.text.toLowerCase().indexOf(needle);
        if (offset === -1) return [];
        return [{ agentId: row.agentId, title: row.title, role: row.role, excerpt: row.text.slice(Math.max(0, offset - 120), offset + needle.length + 240), path: `/workspaces/${encodeURIComponent(workspaceId)}?agent=${encodeURIComponent(row.agentId)}` }];
      }).slice(0, 30);
    },
  };
}

export function createNativeHistorySearchTool(workspaceId: string) {
  return defineWorkspaceTool({
    name: "search_native_history", label: "Search native agent history",
    description: "Find literal text in this Workspace’s most recent committed ACP transcript items. Searches across its agents without starting a process. Excludes thoughts, approvals and unfinished turns.",
    parameters: Type.Object({ query: Type.String({ minLength: 1, maxLength: 512 }), agentId: Type.Optional(Type.String({ maxLength: 128 })) }, { additionalProperties: false }),
    async execute(_id, { query, agentId }) {
      return { content: [{ type: "text", text: JSON.stringify(createNativeHistoryStore().search(workspaceId, query, agentId)) }], details: {} };
    },
  });
}
