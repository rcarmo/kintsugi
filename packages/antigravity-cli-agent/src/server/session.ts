import { writeCliSessionFiles, type CliAgentConnection, type CliAgentSession } from "@kintsugi/cli-agent/server";
import { antigravitySessionEnvironment } from "./plugin.ts";

export async function prepareAntigravitySession(workspaceId: string, session: CliAgentSession, connection: CliAgentConnection): Promise<Record<string, string>> {
  await writeCliSessionFiles(workspaceId, session, {
    "antigravity/mcp.json": JSON.stringify({ url: connection.url, token: connection.token }),
    "antigravity/instructions.txt": connection.instructions,
  });
  return { [antigravitySessionEnvironment]: session.directory };
}
