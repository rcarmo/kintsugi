import { Type } from "typebox";
import { Value } from "typebox/value";
import { isJsonObject, shellQuote, type JsonObject } from "@kintsugi/core";
import { registerWorkspaceResponseTransform, registerWorkspaceSubscriptionSecrets } from "@kintsugi/proxy-egress/server";
import { execWorkspaceCommand, listWorkspaces, registerSeededPiAuth } from "@kintsugi/workspace";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { anthropicUsageSource } from "./anthropic-subscription-usage.ts";
import { SubscriptionUsageError } from "./subscription-usage.ts";
import { recordSubscriptionInference } from "./recent-subscription-activity.ts";
import { requireProviderSubscription, usesProviderSubscription } from "./subscription.ts";
import { codexAccountId } from "./codex-token.ts";

const codexToken = "kintsugi-subscription-codex-access";
const codexAccount = "kintsugi-subscription-codex-account";
const anthropicToken = "kintsugi-subscription-anthropic-access";
const antigravityToken = "kintsugi-subscription-antigravity-access";
const antigravityHosts = [
  "daily-cloudcode-pa.googleapis.com",
  "cloudcode-pa.googleapis.com",
  "aicode.googleapis.com",
  "www.googleapis.com",
  "openidconnect.googleapis.com",
];
// A nested installation's Pi gets these instead. Pi only treats Anthropic tokens
// with this prefix as subscriptions, and reads the Codex account from the JWT.
const nestedAnthropicToken = "sk-ant-oat01-kintsugi-nested-anthropic-access";
const nestedAntigravityToken = "kintsugi-nested-antigravity-access";
const nestedCodexToken = placeholderJwt({
  "https://api.openai.com/profile": { email: "subscription@kintsugi.local" },
  "https://api.openai.com/auth": { chatgpt_account_id: codexAccount },
}, "kintsugi-nested-codex-access");
const neverExpires = 4070908800000;
const nestedPiCredentials: JsonObject = {
  anthropic: { type: "oauth", access: nestedAnthropicToken, refresh: "", expires: neverExpires },
  "openai-codex": { type: "oauth", access: nestedCodexToken, refresh: "", expires: neverExpires, accountId: codexAccount },
  antigravity: { type: "oauth", access: nestedAntigravityToken, refresh: "", expires: neverExpires },
};

function placeholderJwt(claims: JsonObject, signature: string): string {
  return [Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"), Buffer.from(JSON.stringify(claims)).toString("base64url"), signature].join(".");
}

export function registerSubscriptionCli(getRuntime: () => Promise<ModelRuntime>): void {
  async function subscriptionToken(provider: string): Promise<string> {
    const auth = await (await getRuntime()).getAuth(provider);
    if (auth?.source !== "OAuth" || !auth.auth.apiKey) throw new Error(`Connect a ${provider} subscription in Kintsugi to use this CLI.`);
    return auth.auth.apiKey;
  }
  async function usesConnectedSubscription(request: Request, provider: "anthropic" | "openai-codex" | "antigravity"): Promise<boolean> {
    const auth = await (await getRuntime()).getAuth(provider);
    return auth?.source === "OAuth" && !!auth.auth.apiKey && request.headers.get("authorization") === `Bearer ${auth.auth.apiKey}`;
  }
  registerWorkspaceResponseTransform("codex-accounts-check", async (response, request) => {
    if (new URL(request.url).hostname !== "chatgpt.com" || !["/api/codex/accounts/check", "/backend-api/wham/accounts/check"].includes(new URL(request.url).pathname) || !response.ok) return response;
    const accountId = codexAccountId(await subscriptionToken("openai-codex"));
    return maskCodexAccountDiscovery(response, accountId);
  });
  registerWorkspaceResponseTransform("codex-subscription-activity", async (response, request) => {
    const url = new URL(request.url);
    const inference = (url.hostname === "chatgpt.com" && /^\/(?:backend-api|api)\/codex\/responses(?:\/|$)/.test(url.pathname))
      || (url.hostname === "api.openai.com" && url.pathname === "/v1/responses");
    if (!inference || request.method !== "POST" || !response.ok) return response;
    if (await usesConnectedSubscription(request, "openai-codex")) recordSubscriptionInference("openai-codex");
    return response;
  });
  // Claude Code responses carry the subscription's limits; keeping them spares the
  // usage view from asking Anthropic separately while agents are working.
  registerWorkspaceResponseTransform("anthropic-subscription-usage", async (response, request) => {
    const url = new URL(request.url);
    if (url.hostname !== "api.anthropic.com") return response;
    const inference = url.pathname === "/v1/messages" && request.method === "POST";
    const hasLimits = response.headers.has("anthropic-ratelimit-unified-status");
    if (!inference && !hasLimits) return response;
    // Only Kintsugi's connected subscription, not a login made inside the workspace.
    if (!(await usesConnectedSubscription(request, "anthropic"))) return response;
    try {
      if (hasLimits) anthropicUsageSource.observe(response.headers);
      if (inference && response.ok) recordSubscriptionInference("anthropic");
    } catch (error) {
      // Usage is a side channel; never fail Claude Code's request over it.
      if (!(error instanceof SubscriptionUsageError)) throw error;
      console.warn(`[usage] ${error.message}`);
    }
    return response;
  });
  registerWorkspaceResponseTransform("antigravity-subscription-activity", async (response, request) => {
    const url = new URL(request.url);
    const inference = (url.hostname === "daily-cloudcode-pa.googleapis.com" || url.hostname === "cloudcode-pa.googleapis.com" || url.hostname === "aicode.googleapis.com")
      && /:(?:streamGenerateContent|generateContent|internalAtomicAgenticChat|generateChat|streamGenerateChat)$/.test(url.pathname);
    if (!inference || request.method !== "POST" || !response.ok) return response;
    if (await usesConnectedSubscription(request, "antigravity")) recordSubscriptionInference("antigravity");
    return response;
  });
  registerWorkspaceSubscriptionSecrets({
    codexSubscription: { placeholder: codexToken, hosts: ["chatgpt.com", "api.openai.com"], value: "", resolve: () => subscriptionToken("openai-codex") },
    codexAccount: { placeholder: codexAccount, hosts: ["chatgpt.com", "api.openai.com"], value: "", resolve: async () => {
      const token = await subscriptionToken("openai-codex");
      return codexAccountId(token);
    } },
    anthropicSubscription: { placeholder: anthropicToken, hosts: ["api.anthropic.com"], value: "", resolve: () => subscriptionToken("anthropic") },
    antigravitySubscription: { placeholder: antigravityToken, hosts: antigravityHosts, value: "", resolve: () => subscriptionToken("antigravity") },
    nestedCodexSubscription: { placeholder: nestedCodexToken, hosts: ["chatgpt.com", "api.openai.com"], value: "", resolve: () => subscriptionToken("openai-codex") },
    nestedAnthropicSubscription: { placeholder: nestedAnthropicToken, hosts: ["api.anthropic.com"], value: "", resolve: () => subscriptionToken("anthropic") },
    nestedAntigravitySubscription: { placeholder: nestedAntigravityToken, hosts: antigravityHosts, value: "", resolve: () => subscriptionToken("antigravity") },
  });
  registerSeededPiAuth(seededPiAuth);
}

/** A nested installation copies Pi's auth.json once, but Anthropic and OpenAI
 * rotate refresh tokens: whichever installation refreshes first would sign the
 * other out. Subscriptions get placeholders instead, so only this installation
 * refreshes and its workspace proxy supplies the current token.
 */
export function seededPiAuth(auth: JsonObject): JsonObject {
  const seeded = { ...auth };
  for (const [provider, placeholder] of Object.entries(nestedPiCredentials)) {
    const credential = auth[provider];
    if (isJsonObject(credential) && credential.type === "oauth") seeded[provider] = placeholder;
  }
  return seeded;
}

/** Codex 0.154+ checks that its selected account appears in accounts/check.
 * Keep the real account ID in the host: translate that endpoint's selected ID
 * back to the placeholder in the response, just as requests translate it out.
 */
export async function maskCodexAccountDiscovery(response: Response, accountId: string): Promise<Response> {
  const payload: unknown = await response.clone().json().catch(() => null);
  if (!Value.Check(Type.Object({
    accounts: Type.Array(Type.Object({ id: Type.String() })),
    account_ordering: Type.Optional(Type.Array(Type.String())),
    default_account_id: Type.Optional(Type.String()),
  }), payload)) return response;
  for (const account of payload.accounts) if (account.id === accountId) account.id = codexAccount;
  if (payload.account_ordering) payload.account_ordering = payload.account_ordering.map(id => id === accountId ? codexAccount : id);
  if (payload.default_account_id === accountId) payload.default_account_id = codexAccount;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(JSON.stringify(payload), { status: response.status, statusText: response.statusText, headers });
}

// Only placeholders enter the sandbox. Pi owns refresh tokens and refresh serialization.
// Far-future timestamps keep the CLIs from trying to refresh these non-credentials.
export function subscriptionCliFiles(): Array<{ provider: string; path: string; content: string; marker: string }> {
  const idToken = placeholderJwt({
    email: "subscription@kintsugi.local",
    "https://api.openai.com/auth": { chatgpt_account_id: codexAccount },
  }, "kintsugi");
  return [
    { provider: "openai-codex", path: ".codex/auth.json", marker: codexToken, content: JSON.stringify({
      auth_mode: "chatgpt", OPENAI_API_KEY: null,
      tokens: { id_token: idToken, access_token: codexToken, refresh_token: "", account_id: codexAccount },
      last_refresh: "2099-01-01T00:00:00Z",
    }) },
    { provider: "anthropic", path: ".claude/.credentials.json", marker: anthropicToken, content: JSON.stringify({
      // An empty refresh token means revoked/expired to Claude Code. Null means
      // there is no local refresh credential; Kintsugi owns token refresh instead.
      claudeAiOauth: { accessToken: anthropicToken, refreshToken: null, expiresAt: neverExpires, scopes: ["user:inference", "user:profile"] },
    }) },
    { provider: "antigravity", path: ".gemini/antigravity-cli/antigravity-oauth-token", marker: antigravityToken, content: JSON.stringify({
      token: {
        access_token: antigravityToken,
        token_type: "Bearer",
        refresh_token: "",
        expiry: "2099-01-01T00:00:00Z",
        expires_in: 3599,
      },
      auth_method: "consumer",
      id_token_email: "subscription@kintsugi.local",
    }) },
  ];
}

export function hasSubscriptionCli(provider: string): boolean {
  return subscriptionCliFiles().some((file) => file.provider === provider);
}

export async function installSubscriptionCli(workspaceId: string, runtime: ModelRuntime): Promise<void> {
  for (const file of subscriptionCliFiles()) {
    const connected = await usesProviderSubscription(runtime, file.provider);
    const path = shellQuote(`/home/agent/${file.path}`);
    const result = await execWorkspaceCommand(workspaceId, ["sh", "-c", `set -eu
umask 077
${connected ? `if [ ! -e ${path} ] || grep -qF ${shellQuote(file.marker)} ${path}; then
  mkdir -p "$(dirname ${path})"
  temporary="$(mktemp ${path}.XXXXXX)"
  printf '%s\\n' ${shellQuote(file.content)} > "$temporary"
  mv "$temporary" ${path}
fi` : `if [ -f ${path} ] && grep -qF ${shellQuote(file.marker)} ${path}; then rm ${path}; fi`}`]);
    if (result.exitCode !== 0) throw new Error(`Could not configure subscription CLI: ${result.stderr}`);
  }
}

/** An app-owned Codex home must use the configured subscription, never a workspace login. */
export async function installCodexSubscriptionAuth(workspaceId: string, codexHome: string, runtime: Pick<ModelRuntime, "listCredentials">): Promise<void> {
  await installAppOwnedSubscriptionAuth(workspaceId, "openai-codex", "Codex", `${codexHome}/auth.json`, runtime);
}

/** An app-owned Claude config directory must use the configured subscription, never a workspace login. */
export async function installClaudeSubscriptionAuth(workspaceId: string, configDirectory: string, runtime: Pick<ModelRuntime, "listCredentials">): Promise<void> {
  await installAppOwnedSubscriptionAuth(workspaceId, "anthropic", "Claude", `${configDirectory}/.credentials.json`, runtime);
}

export async function installAntigravitySubscriptionAuth(workspaceId: string, appDataDirectory: string, runtime: Pick<ModelRuntime, "listCredentials">): Promise<void> {
  await installAppOwnedSubscriptionAuth(workspaceId, "antigravity", "Antigravity", `${appDataDirectory}/antigravity-oauth-token`, runtime);
}

async function installAppOwnedSubscriptionAuth(workspaceId: string, provider: string, label: string, path: string, runtime: Pick<ModelRuntime, "listCredentials">): Promise<void> {
  await requireProviderSubscription(runtime, provider, label);
  const file = subscriptionCliFiles().find(file => file.provider === provider)!;
  const result = await execWorkspaceCommand(workspaceId, ["sh", "-c", `set -eu\numask 077\nmkdir -p "$(dirname ${shellQuote(path)})"\ncat > ${shellQuote(path)}`], { stdin: file.content });
  if (result.exitCode !== 0) throw new Error(`Could not configure ${label} subscription: ${result.stderr}`);
}

export async function syncSubscriptionClis(runtime: ModelRuntime): Promise<void> {
  for (const workspace of (await listWorkspaces({ inspectImages: false })).workspaces) {
    if (!workspace.parked) await installSubscriptionCli(workspace.id, runtime);
  }
}
