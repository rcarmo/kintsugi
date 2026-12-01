import {McpOAuthAuthorizationRequiredError} from "@earendil-works/pi-mcp/oauth";
import { McpClient, StreamableHttpTransport, McpHttpError, McpSessionExpiredError, McpConnectionClosedError, McpTimeoutError, createMcpToolName, normalizeMcpInputSchema, toLlmContent, type Tool as McpTool, type McpFetch, type AuthProvider } from "@earendil-works/pi-mcp";
import {createHash} from "node:crypto";
import { defineExtension, defineTool, type JsonObject, type ConversationId } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { Context } from "@earendil-works/chord/context";
export type McpHttpConnection = {id:string;name:string;url:string;bearer:string;auth?:"none"|"bearer"|"oauth";allowHttp:boolean;timeoutSeconds:number};
export function mcpEndpoint(value:string,allowHttp=false):string {
  const url = new URL(value);
  if (!["https:","http:"].includes(url.protocol) || url.username || url.password || url.hash || url.search) throw new Error("Use an HTTP(S) MCP endpoint without credentials, query or fragment.");
  if (url.protocol === "http:" && !allowHttp) throw new Error("Allow HTTP for this trusted-network connection, or use HTTPS.");
  return url.href;
}
/** An authenticated Streamable HTTP session. Bearer-token sessions do not require OAuth discovery. */
export async function connectMcpHttp(config:McpHttpConnection,fetcher:McpFetch = fetch,authProvider?:AuthProvider,signal?:AbortSignal) {
  const endpoint = mcpEndpoint(config.url,config.allowHttp);
  const provider=config.auth==="none"?undefined:authProvider;
  if (!provider && config.auth!=="none" && (!config.bearer || /[\r\n]/.test(config.bearer))) throw new Error("Enter a bearer token without line breaks.");
  const client = new McpClient({name:"kintsugi",version:"1",requestTimeoutMs:config.timeoutSeconds*1000});
  const transport = new StreamableHttpTransport({url:endpoint,headers:provider?undefined:config.auth==="none"?undefined:{Authorization:`Bearer ${config.bearer}`},authProvider:provider,fetch:async (input,init) => {
    const target = new URL(input instanceof Request ? input.url : String(input));
    if (target.href !== endpoint) throw new Error("MCP request left the configured endpoint.");
    return fetcher(input,{...init,redirect:"error"});
  }});
  let closing:Promise<void>|undefined;
  const abort=()=>{closing??=client.close();};
  signal?.addEventListener("abort",abort,{once:true});
  try {signal?.throwIfAborted();await client.connect(transport);return {client,tools:client.serverCapabilities?.tools ? await client.listTools({signal}) : []};}
  catch (error) {await client.close();throw error;}
  finally {signal?.removeEventListener("abort",abort);await closing;}
}
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Transport exceptions are external input; expose only known status classes, never raw bodies.
export function mcpFailure(error:unknown):string {
  // External errors are deliberately not echoed: HTTP bodies may contain credentials or server diagnostics.
  if (error instanceof Error && error.name === "McpOAuthAuthorizationRequiredError") return "Sign in to this MCP server in Settings.";
  if (error instanceof Error && "status" in error) {
    if (error.status === 401) return "Authentication failed. Replace the server token.";
    if (error.status === 403) return "This credential is not allowed to perform that operation.";
    if (error.status === 404) return "The MCP endpoint or session is no longer available. Reconnect.";
  }
  return "MCP request failed. Check the endpoint, certificate and server availability.";
}
/** Connection retries never repeat a tool invocation. External transport errors are classified here. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Network/SDK exceptions are external input.
export function retryableMcpFailure(error:unknown):boolean {
  if(error instanceof McpSessionExpiredError)return true;
  if(error instanceof McpHttpError)return [408,425,429].includes(error.status)||error.status>=500;
  if(error instanceof McpConnectionClosedError||error instanceof McpTimeoutError||error instanceof DOMException&&error.name==="TimeoutError")return true;
  const code=Type.Object({code:Type.String()});
  return Value.Check(code,error)&&["ECONNREFUSED","ECONNRESET","EAI_AGAIN","ENOTFOUND","ENETUNREACH","EHOSTUNREACH","ETIMEDOUT","UND_ERR_CONNECT_TIMEOUT","UND_ERR_SOCKET"].includes(error.code);
}
export function lostMcpSession(error:Error):boolean {
  return error instanceof McpOAuthAuthorizationRequiredError||error instanceof McpSessionExpiredError||error instanceof McpConnectionClosedError||error instanceof McpHttpError&&[401,403].includes(error.status);
}
type McpToolOwner=Pick<McpHttpConnection,"id"|"name"> & {revision?:number;url?:string;workspaceId?:string;transport?:"http"|"stdio";command?:string[];workdir?:string};
const aliasText=(value:string)=>value.replace(/[^A-Za-z0-9]+/g,"_").replace(/^_|_$/g,"").slice(0,8).replace(/_$/,"")||"tool";
const aliasDestination=(config:McpToolOwner)=>config.transport==="stdio"?["stdio",config.workspaceId,config.command,config.workdir||"/work"]:["http",config.url];
const aliasOwner=(config:McpToolOwner)=>JSON.stringify([config.id,config.name,aliasDestination(config)]);
const aliasOwnerPrefix=(config:McpToolOwner)=>createHash("sha256").update(aliasOwner(config)).digest("hex").slice(0,16);
/** The current owner namespace is stable across catalogue order and changes with a replaced destination. */
export function mcpToolAliasPrefix(config:McpToolOwner):string {return `mcp__v2_${aliasOwnerPrefix(config)}_`;}
/** Bind a Code Mode alias to the exact connection, operation kind and raw remote name. */
export function mcpToolAlias(config:McpToolOwner,method:"tool"|"resource",remote:string):string {
  const label=aliasText(`${config.name}_${remote}`);
  const digest=createHash("sha256").update(JSON.stringify([aliasOwner(config),method,remote])).digest("hex").slice(0,24);
  return `${mcpToolAliasPrefix(config)}${method==="tool"?"t":"r"}_${label}_${digest}`;
}
/** Legacy normalised name for declarative policy matching, never for execution. */
export function mcpToolPolicyName(server:string,raw:string):string {return createMcpToolName(server,raw);}
/** Register actual MCP tools behind code mode. Every call rechecks the grant and credential revision. */
export function mcpToolsExtension(config:McpToolOwner,tools:readonly McpTool[],clientFor:(conversationId:ConversationId,context:Context) => Promise<McpClient>,onFailure?:(error:Error)=>void) {
  const details=(tool:string)=>({mcpConnectionId:config.id,mcpConnectionRevision:config.revision??0,mcpServer:config.name,mcpTool:tool});
  const registered = tools.map(tool => defineTool({
    name:mcpToolAlias(config,"tool",tool.name),description:tool.description ?? tool.name,parameters:Type.Unsafe<JsonObject>(normalizeMcpInputSchema(tool.inputSchema)),structuredOutputSchema:tool.outputSchema??Type.String(),
    callers:["tools"],deferred:true,replay:"unsafe",
    async execute(args,api,context) {
      const client = await clientFor(api.conversationId,context);
      await api.details(details(tool.name),context);
      try {
        const result = await client.callTool(tool.name,args,{signal:context.abortSignal,onProgress:progress => api.output(`${progress.message ?? "MCP request in progress"}\n`)});
        const output=toLlmContent(result);
        // SDK output limits are for the model. Declare the bounded transport's text
        // contract so Code Mode scripts receive the complete original string.
        const structuredOutput=result.isError===true?undefined:tool.outputSchema===undefined?output.flatMap(block=>block.type==="text"?[block.text]:[]).join("\n"):result.structuredContent===undefined?undefined:JSON.parse(JSON.stringify(result.structuredContent));
        return {output,structuredOutput,isError:result.isError === true,details:details(tool.name)};
      } catch (error) {context.abortSignal?.throwIfAborted();if(error instanceof Error)onFailure?.(error);throw new Error(mcpFailure(error));}
    },
  }));
  // Servers may publish additional contracts as resources or URI templates.
  const resources = [defineTool({name:mcpToolAlias(config,"resource","resources_list"),description:`List ${config.name} resources and URI templates.`,parameters:Type.Object({}),structuredOutputSchema:Type.Object({resources:Type.Array(Type.Unknown()),templates:Type.Array(Type.Unknown())}),callers:["tools"],deferred:true,replay:"unsafe",async execute(_args,api,context) {
    const client = await clientFor(api.conversationId,context);
    try {const resources = client.serverCapabilities?.resources ? await client.listResources({signal:context.abortSignal}) : [],templates = client.serverCapabilities?.resources ? await client.listResourceTemplates({signal:context.abortSignal}) : [];
      return {structuredOutput:JSON.parse(JSON.stringify({resources,templates})),details:details("resources_list")};
    } catch (error) {context.abortSignal?.throwIfAborted();if(error instanceof Error)onFailure?.(error);throw new Error(mcpFailure(error));}
  }}),defineTool({name:mcpToolAlias(config,"resource","resource_read"),description:`Read a discovered ${config.name} resource URI, including memory://catalog and advertised workflow templates.`,parameters:Type.Object({uri:Type.String({minLength:1,maxLength:2048})}),structuredOutputSchema:Type.Object({contents:Type.Array(Type.Unknown())}),callers:["tools"],deferred:true,replay:"unsafe",async execute(args,api,context) {
    const client = await clientFor(api.conversationId,context);
    try {return {structuredOutput:JSON.parse(JSON.stringify(await client.readResource(args.uri,{signal:context.abortSignal}))),details:details("resource_read")};}
    catch (error) {context.abortSignal?.throwIfAborted();if(error instanceof Error)onFailure?.(error);throw new Error(mcpFailure(error));}
  }})];
  const exposed=[...registered,...resources];
  if(new Set(exposed.map(tool=>tool.name)).size!==exposed.length)throw new Error("MCP catalogue contains duplicate tool identities");
  return defineExtension({name:`kintsugi.mcp.${config.id}`,tools:exposed});
}
