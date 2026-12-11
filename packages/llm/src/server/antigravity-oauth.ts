import { createHash, randomBytes } from "node:crypto";
import { createProvider, type OAuthCredential, type Provider } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { Fetcher } from "./subscription-usage.ts";

const authorizationEndpoint = "https://accounts.google.com/o/oauth2/auth";
const tokenEndpoint = "https://oauth2.googleapis.com/token";
const redirectUri = "https://antigravity.google/oauth-callback";
const clientId = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const clientSecret = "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";
export const antigravityCloudCodeBaseUrl = "https://daily-cloudcode-pa.googleapis.com";
const antigravityUserAgent = "antigravity/cli/1.5.25";

export function antigravityCloudCodeHeaders(accessToken: string) {
  return {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": antigravityUserAgent,
  };
}
const scopes = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
  "https://www.googleapis.com/auth/aicode",
  "openid",
].join(" ");

const tokenResponseSchema = Type.Object({
  access_token: Type.String({ minLength: 1 }),
  expires_in: Type.Number({ exclusiveMinimum: 0 }),
  refresh_token: Type.Optional(Type.String({ minLength: 1 })),
});

const oauthErrorSchema = Type.Object({
  error: Type.Optional(Type.String()),
  error_description: Type.Optional(Type.String()),
});

export function parseAntigravityAuthorizationInput(input: string, expectedState: string): string {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("Authorization code is required.");
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    const url = new URL(trimmed);
    const error = url.searchParams.get("error");
    if (error) throw new Error(`Google sign-in failed: ${url.searchParams.get("error_description") ?? error}`);
    const state = url.searchParams.get("state");
    if (state && state !== expectedState) throw new Error("OAuth state mismatch. Start sign-in again.");
    const code = url.searchParams.get("code")?.trim();
    if (!code) throw new Error("The pasted URL does not contain an authorization code.");
    return code;
  }
  return trimmed;
}

async function exchangeToken(params: Record<string, string>, signal: AbortSignal, fetcher: Fetcher): Promise<{ accessToken: string; refreshToken?: string; expires: number }> {
  const response = await fetcher(tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ ...params, client_id: clientId, client_secret: clientSecret }).toString(),
    signal,
    redirect: "error",
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = Value.Check(oauthErrorSchema, payload) ? payload.error_description ?? payload.error : undefined;
    throw new Error(detail ? `Google OAuth failed: ${detail}` : `Google OAuth failed (HTTP ${response.status}).`);
  }
  if (!Value.Check(tokenResponseSchema, payload)) {
    throw new Error("Google OAuth returned an unrecognized token response.");
  }
  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
    expires: Date.now() + payload.expires_in * 1000,
  };
}

export function createAntigravityProvider(fetcher: Fetcher = fetch): Provider {
  return createProvider({
    id: "antigravity",
    name: "Antigravity",
    models: [],
    api: {
      stream() { throw new Error("Antigravity runs through the Antigravity CLI."); },
      streamSimple() { throw new Error("Antigravity runs through the Antigravity CLI."); },
    },
    auth: {
      oauth: {
        name: "Antigravity",
        isSubscription: true,
        async login(interaction): Promise<OAuthCredential> {
          const verifier = randomBytes(32).toString("base64url");
          const challenge = createHash("sha256").update(verifier).digest("base64url");
          const state = randomBytes(16).toString("base64url");
          const url = `${authorizationEndpoint}?${new URLSearchParams({
            access_type: "offline",
            client_id: clientId,
            code_challenge: challenge,
            code_challenge_method: "S256",
            prompt: "consent",
            redirect_uri: redirectUri,
            response_type: "code",
            scope: scopes,
            state,
          })}`;

          interaction.notify({ type: "auth_url", url });
          const pasted = await interaction.prompt({
            type: "manual_code",
            message: "Paste the authorization code from Antigravity",
            signal: interaction.signal,
          });
          const code = parseAntigravityAuthorizationInput(pasted, state);
          const token = await exchangeToken({
            grant_type: "authorization_code",
            code,
            code_verifier: verifier,
            redirect_uri: redirectUri,
          }, interaction.signal, fetcher);
          if (!token.refreshToken) throw new Error("Google sign-in did not return a refresh token. Try again.");
          return { type: "oauth", access: token.accessToken, refresh: token.refreshToken, expires: token.expires };
        },
        async refresh(credential, signal): Promise<OAuthCredential> {
          if (!credential.refresh) throw new Error("Antigravity credentials cannot be refreshed. Sign in again.");
          const token = await exchangeToken({
            grant_type: "refresh_token",
            refresh_token: credential.refresh,
          }, signal, fetcher);
          return {
            ...credential,
            access: token.accessToken,
            refresh: token.refreshToken ?? credential.refresh,
            expires: token.expires,
          };
        },
        async toAuth(credential) {
          return { apiKey: credential.access };
        },
      },
    },
  });
}
