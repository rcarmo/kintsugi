import {mcpConnections,McpConnectionConflictError} from "./mcp-connections.ts";
import {mcpOAuthVault} from "./mcp-oauth.ts";
import {mcpFailure} from "./mcp-client.ts";
export async function handleMcpOAuth(request:Request,url:URL):Promise<Response|undefined>{
  const match=/^\/settings\/mcp\/oauth\/([a-zA-Z0-9_-]{1,128})\/(start|callback|disconnect)$/.exec(url.pathname);if(!match)return;
  const [,id,action]=match;if(request.method!==(action==="callback"?"GET":"POST"))return new Response("Method not allowed",{status:405});
  const store=await mcpConnections(),config=store.credential(id);
  if(!config||config.transport==="stdio"||config.auth!=="oauth")return new Response("Unknown OAuth connection",{status:404});
  const callbackUrl=new URL(`/settings/mcp/oauth/${id}/callback`,url.origin).href,cookieName=`mcp_oauth_${id}`;
  const cookie=(value:string,age:number)=>`${cookieName}=${value}; Path=/settings/mcp/oauth/${id}; HttpOnly; SameSite=Lax; Max-Age=${age}${url.protocol==="https:"?"; Secure":""}`;
  const headers={"cache-control":"no-store","referrer-policy":"no-referrer"},assertCurrent=()=>{const current=store.credential(id);if(!current||current.revision!==config.revision)throw new McpConnectionConflictError();};let oauthTouched:"start"|"callback"|"disconnect"|undefined;
  try {
    if(action==="disconnect"){
      const form=await request.formData(),text=String(form.get("revision")??"");if(!/^\d+$/.test(text)||Number(text)!==config.revision)throw new McpConnectionConflictError();
      oauthTouched="disconnect";
      await store.saveFenced({...config,enabled:false,accessEpoch:crypto.randomUUID()},config.revision,
        async previous=>mcpOAuthVault(previous,assertCurrent).forget(),
        async previous=>mcpOAuthVault(previous).forget());
      return new Response(null,{status:303,headers:{...headers,location:"/settings?section=mcp","set-cookie":cookie("",0)}});
    }
    if(!config.enabled)throw new Error("Enable the connection before signing in.");
    if(action==="start"){
      const form=await request.formData(),text=String(form.get("revision")??"");if(!/^\d+$/.test(text)||Number(text)!==config.revision)throw new McpConnectionConflictError();
      const browserToken=crypto.randomUUID()+crypto.randomUUID();oauthTouched="start";const result=await mcpOAuthVault(config,assertCurrent).begin(callbackUrl,browserToken);assertCurrent();
      const redirect=result.kind==="authorized"?"/settings?section=mcp":result.authorizationUrl,responseHeaders=new Headers(headers);
      responseHeaders.set("location",redirect);if(result.kind==="redirect")responseHeaders.set("set-cookie",cookie(browserToken,600));
      return new Response(null,{status:303,headers:responseHeaders});
    }
    const browserToken=request.headers.get("cookie")?.split(";").map(item=>item.trim()).find(item=>item.startsWith(cookieName+"="))?.slice(cookieName.length+1)??"";
    const code=url.searchParams.get("code"),state=url.searchParams.get("state");if(!code||!state||url.searchParams.has("error"))throw new Error("MCP sign-in was cancelled.");
    const vault=mcpOAuthVault(config,assertCurrent);oauthTouched="callback";await vault.complete({code,state,iss:url.searchParams.get("iss")??undefined},browserToken,callbackUrl);
    await store.save({...config,accessEpoch:crypto.randomUUID()},config.revision);const current=store.credential(id);if(!current)throw new McpConnectionConflictError();
    await vault.markRevision(config.revision,current.revision,()=>{const row=store.credential(id);if(!row||row.revision!==current.revision)throw new McpConnectionConflictError();});
    return new Response(null,{status:303,headers:{...headers,location:"/settings?section=mcp","set-cookie":cookie("",0)}});
  }catch(error){if(error instanceof McpConnectionConflictError&&oauthTouched){const vault=mcpOAuthVault(config);if(oauthTouched==="start")await vault.clearPendingRevision(config.revision);else await vault.clearRevision(config.revision);}return new Response(`${error instanceof McpConnectionConflictError?error.message:mcpFailure(error)} Return to MCP Settings and start sign-in again.`,{status:error instanceof McpConnectionConflictError?409:400,headers:{...headers,"content-type":"text/plain; charset=utf-8"}});}
}
