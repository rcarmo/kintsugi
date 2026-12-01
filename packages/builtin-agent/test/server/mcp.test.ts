import {afterEach,expect,test} from "bun:test";
import {mkdtemp,rm,stat} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {BACKGROUND_CONTEXT as context} from "@earendil-works/chord/context";
import {createRegistry,Harness,MemoryStorage} from "@earendil-works/pi-durable";
import {createCodemodeExtension} from "@earendil-works/pi-durable/codemode";
import {createWorkspaceCodemodeExtension} from "../../../codemode/src/server/extension.ts";
import {createWorkspaceMcpRuntime} from "../../src/server/mcp-runtime.ts";
import {WorkspaceAgents} from "../../src/server/durable-workspace.ts";
import {CodemodeSandbox} from "@earendil-works/pi-codemode";
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall,contentText} from "@earendil-works/pi-ai";
import {connectMcpHttp,mcpEndpoint,mcpFailure,mcpToolAlias,mcpToolAliasPrefix,mcpToolPolicyName,mcpToolsExtension} from "../../src/server/mcp-client.ts";
import {McpConnectionStore,mcpConnections} from "../../src/server/mcp-connections.ts";
const cleanup:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();});
const config={id:"fixture",name:"fixture",url:"https://memory.example/mcp",bearer:"private-fixture-token",allowHttp:false,timeoutSeconds:2};
test("MCP endpoints require explicit HTTP and reject URL credentials, queries and fragments",()=>{
  expect(mcpEndpoint(config.url)).toBe(config.url);
  expect(()=>mcpEndpoint("http://localhost/mcp")).toThrow();
  expect(mcpEndpoint("http://localhost/mcp",true)).toBe("http://localhost/mcp");
  for(const endpoint of ["https://user:pass@memory.example/mcp","https://memory.example/mcp?token=x","https://memory.example/mcp#secret","file:///tmp/socket"])expect(()=>mcpEndpoint(endpoint,true)).toThrow();
  expect(mcpFailure(new Error(config.bearer))).not.toContain(config.bearer);
});
test("explicit anonymous HTTP sends no bearer or OAuth material",async()=>{
  let requests=0;const server=Bun.serve({port:0,async fetch(request){
    requests++;expect(request.headers.get("authorization")).toBeNull();if(request.method==="GET")return new Response(null,{status:405});if(request.method==="DELETE")return new Response(null,{status:200});
    // SAFETY: This private loopback fixture receives only the SDK client request below.
    const rpc=await request.json() as {id?:number;method:string};if(rpc.id===undefined)return new Response(null,{status:202});
    return Response.json({jsonrpc:"2.0",id:rpc.id,result:rpc.method==="initialize"?{protocolVersion:"2025-03-26",capabilities:{},serverInfo:{name:"public",version:"1"}}:{}});
  }});cleanup.push(async()=>{server.stop(true);});
  const connected=await connectMcpHttp({...config,url:server.url.href,allowHttp:true,auth:"none",bearer:"MUST_NOT_BE_FORWARDED"});cleanup.push(()=>connected.client.close());
  expect(connected.tools).toEqual([]);expect(requests).toBeGreaterThan(0);
});

test("MCP bearer requests cannot follow redirects or leave the configured endpoint",async()=>{
  let leaked=0;const destination=Bun.serve({port:0,fetch(){leaked++;return new Response("leak");}});cleanup.push(async()=>{destination.stop(true);});
  const redirect=Bun.serve({port:0,fetch(){return Response.redirect(destination.url,307);}});cleanup.push(async()=>{redirect.stop(true);});
  await expect(connectMcpHttp({...config,url:redirect.url.href,allowHttp:true})).rejects.toThrow();expect(leaked).toBe(0);
});
test("MCP connection persistence is private, redacts listings and revisions revoke stale credentials",async()=>{
  const directory=await mkdtemp(join(tmpdir(),"kintsugi-mcp-"));cleanup.push(()=>rm(directory,{recursive:true,force:true}));
  const store=new McpConnectionStore(directory);await store.load();let changes=0;store.watch(async()=>{changes++;});
  await store.save({...config,enabled:true,workspaceId:"workspace",agentIds:["agent"]});
  expect(JSON.stringify(store.list())).not.toContain(config.bearer);expect(store.credential(config.id)?.revision).toBe(1);
  expect((await stat(join(directory,"mcp/connections.json"))).mode&0o777).toBe(0o600);
  const reopened=new McpConnectionStore(directory);await reopened.load();expect(reopened.credential(config.id)?.bearer).toBe(config.bearer);
  await store.save({...store.credential(config.id)!,enabled:false});expect(store.credential(config.id)?.revision).toBe(2);
  await store.remove(config.id);expect(store.list()).toHaveLength(0);expect(changes).toBe(3);
});
test("native MCP adapter exposes only code mode, preserves structured results and rechecks access on every call",async()=>{
  const directory=await mkdtemp(join(tmpdir(),"mcp-runtime-")),old=process.env.KINTSUGI_DATA_DIR;process.env.KINTSUGI_DATA_DIR=directory;
  cleanup.push(async()=>{if(old===undefined)delete process.env.KINTSUGI_DATA_DIR;else process.env.KINTSUGI_DATA_DIR=old;await rm(directory,{recursive:true,force:true});});
  let rpcCalls=0,stall=false;const methods:string[]=[],started=Promise.withResolvers<void>(),pending=Promise.withResolvers<Response>();
  cleanup.push(async()=>{pending.resolve(Response.json({}));});
  const server=Bun.serve({port:0,async fetch(request){
    expect(request.headers.get("authorization")).toBe(`Bearer ${config.bearer}`);
    if(request.method==="GET")return new Response(null,{status:405});
    if(request.method==="DELETE")return new Response(null,{status:200});
    // SAFETY: This loopback test server receives only JSON-RPC requests from the SDK client below.
    const rpc=await request.json() as {id?:number;method:string};methods.push(rpc.method);
    if(rpc.id===undefined)return new Response(null,{status:202});
    if(rpc.method==="tools/call"&&stall){rpcCalls++;started.resolve();return pending.promise;}
    const result=(()=>{switch(rpc.method){
      case "initialize":return {protocolVersion:"2025-03-26",capabilities:{tools:{},resources:{}},serverInfo:{name:"fixture",version:"1"}};
      case "tools/list":return {tools:[{name:"items",description:"List items",inputSchema:{type:"object",properties:{}},outputSchema:{type:"object",properties:{items:{type:"array",items:{type:"string"}}},required:["items"]}}]};
      case "tools/call":rpcCalls++;return {content:[{type:"text",text:'{"items":["alpha","beta"]}'}],structuredContent:{items:["alpha","beta"]}};
      case "resources/list":return {resources:[{uri:"memory://catalog",name:"catalog"}]};
      case "resources/templates/list":return {resourceTemplates:[]};
      case "resources/read":return {contents:[{uri:"memory://catalog",text:"Fixture catalog"}]};
      default:throw new Error(`Unexpected RPC ${rpc.method}`);
    }})();
    return Response.json({jsonrpc:"2.0",id:rpc.id,result},{headers:{"mcp-session-id":"fixture-session"}});
  }});cleanup.push(async()=>{server.stop(true);});
  const store=await mcpConnections();await store.save({...config,url:server.url.href,allowHttp:true,enabled:true,workspaceId:"workspace",agentIds:["allowed"]});
  const owner=store.credential(config.id)!,itemsAlias=mcpToolAlias(owner,"tool","items"),resourceAlias=mcpToolAlias(owner,"resource","resource_read");
  const registry=createRegistry();registry.install(createWorkspaceCodemodeExtension("workspace",new CodemodeSandbox(),async()=>({text:""})));
  const models=createModels(),faux=fauxProvider({tokensPerSecond:100000});models.setProvider(faux.provider);
  const harness=await Harness.open(new MemoryStorage(),{registry,models},context);cleanup.push(()=>harness.close(context));
  const conversation=await harness.root(context);await conversation.configure({model:{provider:"faux",modelId:"faux-1"}},context);
  await harness.commit(async tx=>{(await tx.doc(WorkspaceAgents)).agents.push({agentId:"allowed",durableId:conversation.id,label:"Allowed",title:"Allowed"});},context);
  const runtime=createWorkspaceMcpRuntime("workspace",registry,()=>harness,store);await runtime.attach();await runtime.ready();cleanup.push(()=>runtime.close());
  faux.setResponses([request=>{expect(request.messages.flatMap(message=>message.role==="system"?(message.toolsAdded??[]).map(tool=>tool.name):[])).toEqual(["codemode"]);return fauxAssistantMessage([fauxToolCall("codemode",{code:`const r=await tools.${itemsAlias}({});const catalog=await tools.${resourceAlias}({uri:'memory://catalog'});return {first:r.items[0],catalog};`})],{stopReason:"toolUse"});},request=>{
    const output=request.messages.filter(message=>message.role==="toolResult").map(message=>contentText(message.content)).join("\n");expect(output).toContain("alpha");expect(output).not.toContain("beta");expect(output).toContain("Fixture catalog");expect(JSON.stringify(request)).not.toContain(config.bearer);return fauxAssistantMessage("Done");
  }]);
  expect((await(await conversation.submit({type:"input",content:"Get items"},context)).wait(context)).status).toBe("done");expect(rpcCalls).toBe(1);expect(methods).toContain("resources/read");
  const other=await harness.commit(async tx=>{const row=await tx.createConversation({ownership:{kind:"ownerless"}});(await tx.doc(WorkspaceAgents)).agents.push({agentId:"denied",durableId:row.id,label:"Denied",title:"Denied"});return row;},context);
  const denied=(await harness.conversation(other.id,context))!;await denied.configure({model:{provider:"faux",modelId:"faux-1"}},context);
  faux.setResponses([request=>{expect(JSON.stringify(request)).not.toContain("List items");return fauxAssistantMessage([fauxToolCall("codemode",{code:`await tools.${itemsAlias}({});`})],{stopReason:"toolUse"});},fauxAssistantMessage("Denied")]);
  await(await denied.submit({type:"input",content:"Try ungranted server"},context)).wait(context);expect(rpcCalls).toBe(1);
  await store.save({...store.credential(config.id)!,enabled:false});faux.setResponses([fauxAssistantMessage([fauxToolCall("codemode",{code:`await tools.${itemsAlias}({});`})],{stopReason:"toolUse"}),fauxAssistantMessage("Denied")]);
  await(await conversation.submit({type:"input",content:"Try again"},context)).wait(context);expect(rpcCalls).toBe(1);
  // Reconnect replaces the old registry schemas and client; Stop must cancel a waiting remote call.
  await store.save({...store.credential(config.id)!,enabled:true});await runtime.ready();stall=true;
  faux.setResponses([fauxAssistantMessage([fauxToolCall("codemode",{code:`await tools.${itemsAlias}({});`})],{stopReason:"toolUse"})]);
  const blocked=await conversation.submit({type:"input",content:"Wait for remote result"},context);await started.promise;
  await conversation.abort(context);expect((await blocked.status(context)).status).toBe("unanswered");expect(rpcCalls).toBe(2);
});

test("resource-only servers connect without unsupported tool discovery and follow resource cursors",async()=>{
  const methods:string[]=[];
  const server=Bun.serve({port:0,async fetch(request){
    if(request.method==="GET")return new Response(null,{status:405});
    if(request.method==="DELETE")return new Response(null,{status:200});
    // SAFETY: This private loopback fixture accepts only our SDK's JSON-RPC requests.
    const rpc=await request.json() as {id?:number;method:string;params?:{cursor?:string}};
    methods.push(rpc.method);if(rpc.id===undefined)return new Response(null,{status:202});
    if(rpc.method==="tools/list")return Response.json({jsonrpc:"2.0",id:rpc.id,error:{code:-32601,message:"No tools"}});
    const result=rpc.method==="initialize"?{protocolVersion:"2025-03-26",capabilities:{resources:{}},serverInfo:{name:"resources",version:"1"}}:rpc.method==="resources/list"?{resources:[{uri:rpc.params?.cursor?"memory://second":"memory://first",name:"resource"}],nextCursor:rpc.params?.cursor?undefined:"second"}:rpc.method==="resources/templates/list"?{resourceTemplates:[]}:{contents:[{uri:"memory://first",text:"original resource"}]};
    return Response.json({jsonrpc:"2.0",id:rpc.id,result});
  }});cleanup.push(async()=>{server.stop(true);});
  const {client,tools}=await connectMcpHttp({...config,url:server.url.href,allowHttp:true});cleanup.push(()=>client.close());
  expect(tools).toEqual([]);expect(methods).not.toContain("tools/list");
  expect((await client.listResources()).map(row=>row.uri)).toEqual(["memory://first","memory://second"]);
  expect((await client.readResource("memory://first")).contents[0]).toMatchObject({text:"original resource"});
});

const statusPayload={status:"success",data:{ready:true}};
const statusText=JSON.stringify(statusPayload);
const statusSchema={type:"object",properties:{status:{type:"string"}},required:["status"]};
for(const fixture of [
  {label:"schema-less text plus structured content",schema:undefined,result:{content:[{type:"text",text:statusText}],structuredContent:statusPayload},value:statusText,rejects:false},
  {label:"schema-less structured-only content",schema:undefined,result:{content:[],structuredContent:statusPayload},value:JSON.stringify(statusPayload,null,2),rejects:false},
  {label:"schema-less structured null",schema:undefined,result:{content:[],structuredContent:null},value:"null",rejects:false},
  {label:"schema-less plain text",schema:undefined,result:{content:[{type:"text",text:"ready"}]},value:"ready",rejects:false},
  {label:"explicit error despite success-looking payload",schema:undefined,result:{content:[{type:"text",text:statusText}],structuredContent:statusPayload,isError:true},value:undefined,rejects:true},
  {label:"declared structured output",schema:statusSchema,result:{content:[{type:"text",text:statusText}],structuredContent:statusPayload},value:statusPayload,rejects:false},
  {label:"invalid declared structured output",schema:statusSchema,result:{content:[{type:"text",text:"invalid status"}],structuredContent:{status:42}},value:undefined,rejects:true},
])test(`MCP nested result contract: ${fixture.label}`,async()=>{
  let calls=0;
  const server=Bun.serve({port:0,async fetch(request){
    if(request.method==="GET")return new Response(null,{status:405});
    if(request.method==="DELETE")return new Response(null,{status:200});
    // SAFETY: Only our SDK client sends JSON-RPC to this private loopback fixture.
    const rpc=await request.json() as {id?:number;method:string};
    if(rpc.id===undefined)return new Response(null,{status:202});
    let result;
    switch(rpc.method){
      case "initialize":result={protocolVersion:"2025-03-26",capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"}};break;
      case "tools/list":result={tools:[{name:"probe",inputSchema:{type:"object",properties:{}},outputSchema:fixture.schema}]};break;
      case "tools/call":calls++;result=fixture.result;break;
      default:throw new Error(`Unexpected RPC ${rpc.method}`);
    }
    return Response.json({jsonrpc:"2.0",id:rpc.id,result});
  }});cleanup.push(async()=>{server.stop(true);});
  const {client,tools}=await connectMcpHttp({...config,url:server.url.href,allowHttp:true});cleanup.push(()=>client.close());
  const registry=createRegistry();registry.install(createCodemodeExtension({sandbox:new CodemodeSandbox(),models:false}));
  registry.install(mcpToolsExtension(config,tools,async()=>client));
  const models=createModels(),faux=fauxProvider({tokensPerSecond:100000});models.setProvider(faux.provider);
  const harness=await Harness.open(new MemoryStorage(),{registry,models},context);cleanup.push(()=>harness.close(context));
  const conversation=await harness.root(context);await conversation.configure({model:{provider:"faux",modelId:"faux-1"}},context);
  const code=`let rejected=false,value;try{value=await tools.${mcpToolAlias(config,"tool","probe")}({});}catch{rejected=true;}
    if(rejected!==${fixture.rejects})throw Error("Incorrect MCP error status");
    if(!rejected&&JSON.stringify(value)!==JSON.stringify(${JSON.stringify(fixture.value)}))throw Error("Changed MCP return value");
    return "MCP_CONTRACT_OK";`;
  faux.setResponses([fauxAssistantMessage([fauxToolCall("codemode",{code})],{stopReason:"toolUse"}),request=>{
    const output=request.messages.filter(message=>message.role==="toolResult").map(message=>contentText(message.content)).join("\n");
    expect(output).toContain("MCP_CONTRACT_OK");expect(output).not.toContain("Script error");return fauxAssistantMessage("Done");
  }]);
  expect((await(await conversation.submit({type:"input",content:"Check MCP result contract"},context)).wait(context)).status).toBe("done");
  expect(calls).toBe(1);
});

for(const structuredOnly of [false,true])test(`MCP schema-less large ${structuredOnly?"structured-only":"text"} output stays complete in Code Mode`,async()=>{
  const value={body:"SYNTHETIC_LARGE_VALUE ".repeat(4500),tail:"ORIGINAL_COMPLETE_TAIL"},text=JSON.stringify(value),expected=structuredOnly?JSON.stringify(value,null,2):text;
  const server=Bun.serve({port:0,async fetch(request){
    if(request.method==="GET")return new Response(null,{status:405});if(request.method==="DELETE")return new Response(null,{status:200});
    // SAFETY: Only the SDK client in this loopback fixture sends JSON-RPC here.
    const rpc=await request.json() as {id?:number;method:string};if(rpc.id===undefined)return new Response(null,{status:202});
    const result=rpc.method==="initialize"?{protocolVersion:"2025-03-26",capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"}}:rpc.method==="tools/list"?{tools:[{name:"probe",inputSchema:{type:"object",properties:{}}}]}:structuredOnly?{content:[],structuredContent:value}:{content:[{type:"text",text}]};
    return Response.json({jsonrpc:"2.0",id:rpc.id,result});
  }});cleanup.push(async()=>{server.stop(true);});
  const {client,tools}=await connectMcpHttp({...config,url:server.url.href,allowHttp:true});cleanup.push(()=>client.close());
  const registry=createRegistry();registry.install(createCodemodeExtension({sandbox:new CodemodeSandbox(),models:false}));registry.install(mcpToolsExtension({...config,url:server.url.href},tools,async()=>client));
  const models=createModels(),faux=fauxProvider({tokensPerSecond:100000});models.setProvider(faux.provider);
  const harness=await Harness.open(new MemoryStorage(),{registry,models},context);cleanup.push(()=>harness.close(context));
  const conversation=await harness.root(context);await conversation.configure({model:{provider:"faux",modelId:"faux-1"}},context);
  const code=`const value=await tools.${mcpToolAlias({...config,url:server.url.href},"tool","probe")}({});if(typeof value!=="string"||value.length!==${expected.length}||JSON.parse(value).tail!=="ORIGINAL_COMPLETE_TAIL")throw Error("Schema-less script value was truncated");return "LARGE_VALUE_OK";`;
  faux.setResponses([fauxAssistantMessage([fauxToolCall("codemode",{code})],{stopReason:"toolUse"}),request=>{expect(request.messages.filter(message=>message.role==="toolResult").map(message=>contentText(message.content)).join("\n")).toContain("LARGE_VALUE_OK");return fauxAssistantMessage("Done");}]);
  expect((await(await conversation.submit({type:"input",content:"Check complete MCP value"},context)).wait(context)).status).toBe("done");
});

test("MCP aliases are owner-bound, order-independent and cannot be reused across kinds or duplicate ads",()=>{
  const owner={...config,url:"https://fixture.example/mcp"},schema={type:"object" as const,properties:{}},tools=["lookup-item","lookup_item","resources_list"].map(name=>({name,description:name,inputSchema:schema}));
  const build=(items:typeof tools)=>mcpToolsExtension(owner,items,async()=>{throw new Error("No invocation");});
  const first=build(tools),second=build([...tools].reverse());
  expect(new Map(first.tools?.map(tool=>[tool.name,tool.description]))).toEqual(new Map(second.tools?.map(tool=>[tool.name,tool.description])));
  expect(first.tools).toHaveLength(5);expect(first.tools?.every(tool=>tool.deferred===true)).toBe(true);
  const hyphen=mcpToolAlias(owner,"tool","lookup-item"),underscore=mcpToolAlias(owner,"tool","lookup_item");
  expect(hyphen).not.toBe(underscore);expect(hyphen).toStartWith(mcpToolAliasPrefix(owner));expect(hyphen.slice(5)).not.toContain("__");expect(hyphen.length).toBeLessThanOrEqual(64);
  expect(build(tools.slice(1)).tools?.some(tool=>tool.name===hyphen)).toBe(false);
  expect(mcpToolAlias({...owner,id:"replacement"},"tool","lookup_item")).not.toBe(underscore);
  expect(mcpToolAlias({...owner,name:"replacement"},"tool","lookup_item")).not.toBe(underscore);
  expect(mcpToolAlias({...owner,url:"https://replacement.example/mcp"},"tool","lookup_item")).not.toBe(underscore);
  expect(mcpToolAlias(owner,"resource","resources_list")).not.toBe(mcpToolAlias(owner,"tool","resources_list"));
  expect(hyphen).not.toBe("mcp__fixture__lookup_item");expect(mcpToolPolicyName("fixture","lookup-item")).toBe("mcp__fixture__lookup_item");
  expect(()=>build([tools[0]!,tools[0]!])).toThrow("duplicate tool identities");
  const stdio={...owner,transport:"stdio" as const,workspaceId:"workspace",command:["bun","server.ts"],workdir:"/work/project"};
  const stdioAlias=mcpToolAlias(stdio,"tool","probe");
  expect(mcpToolAlias({...stdio,workdir:""},"tool","probe")).toBe(mcpToolAlias({...stdio,workdir:"/work"},"tool","probe"));
  expect(mcpToolAlias({...stdio,workdir:undefined},"tool","probe")).toBe(mcpToolAlias({...stdio,workdir:"/work"},"tool","probe"));
  expect(mcpToolAlias({...stdio,workspaceId:"other"},"tool","probe")).not.toBe(stdioAlias);
  expect(mcpToolAlias({...stdio,command:["bun","other.ts"]},"tool","probe")).not.toBe(stdioAlias);
  expect(mcpToolAlias({...stdio,workdir:"/work/other"},"tool","probe")).not.toBe(stdioAlias);
});
