import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { createAntigravityProvider, parseAntigravityAuthorizationInput } from "../../src/server/antigravity-oauth.ts";

test("parses either a raw authorization code or a callback URL", () => {
  expect(parseAntigravityAuthorizationInput("  auth-code-123  ", "state-1")).toBe("auth-code-123");
  expect(parseAntigravityAuthorizationInput("https://antigravity.google/oauth-callback?code=url-code&state=state-1", "state-1")).toBe("url-code");
  expect(() => parseAntigravityAuthorizationInput("https://antigravity.google/oauth-callback?code=url-code&state=wrong", "state-1")).toThrow("state mismatch");
  expect(() => parseAntigravityAuthorizationInput("https://antigravity.google/oauth-callback?error=access_denied", "state-1")).toThrow("access_denied");
  expect(() => parseAntigravityAuthorizationInput("   ", "state-1")).toThrow("required");
});

test("Antigravity OAuth login builds a PKCE URL and exchanges the pasted code for credentials", async () => {
  let authUrl = "";
  let tokenRequest: URLSearchParams | undefined;
  const provider = createAntigravityProvider(async (url, init) => {
    expect(url).toBe("https://oauth2.googleapis.com/token");
    expect(init.method).toBe("POST");
    tokenRequest = new URLSearchParams(String(init.body));
    return Response.json({ access_token: "ya29.access", refresh_token: "1//refresh", expires_in: 3600 });
  });

  const credential = await provider.auth.oauth!.login({
    signal: new AbortController().signal,
    notify(event) {
      if (event.type === "auth_url") authUrl = event.url;
    },
    async prompt(prompt) {
      expect(prompt.type).toBe("manual_code");
      return "pasted-code";
    },
  });

  const parsed = new URL(authUrl);
  expect(parsed.origin + parsed.pathname).toBe("https://accounts.google.com/o/oauth2/auth");
  expect(parsed.searchParams.get("redirect_uri")).toBe("https://antigravity.google/oauth-callback");
  expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
  expect(parsed.searchParams.get("access_type")).toBe("offline");
  expect(parsed.searchParams.get("prompt")).toBe("consent");

  expect(tokenRequest?.get("grant_type")).toBe("authorization_code");
  expect(tokenRequest?.get("code")).toBe("pasted-code");
  expect(tokenRequest?.get("redirect_uri")).toBe("https://antigravity.google/oauth-callback");
  const verifier = tokenRequest?.get("code_verifier") ?? "";
  expect(createHash("sha256").update(verifier).digest("base64url")).toBe(parsed.searchParams.get("code_challenge")!);

  expect(credential.type).toBe("oauth");
  expect(credential.access).toBe("ya29.access");
  expect(credential.refresh).toBe("1//refresh");
  expect(credential.expires).toBeGreaterThan(Date.now());
  expect(await provider.auth.oauth!.toAuth(credential)).toEqual({ apiKey: "ya29.access" });
});

test("Antigravity OAuth refresh preserves the existing refresh token when Google omits a new one", async () => {
  const provider = createAntigravityProvider(async (_url, init) => {
    const params = new URLSearchParams(String(init.body));
    expect(params.get("grant_type")).toBe("refresh_token");
    expect(params.get("refresh_token")).toBe("1//existing");
    return Response.json({ access_token: "ya29.fresh", expires_in: 3600 });
  });

  const refreshed = await provider.auth.oauth!.refresh(
    { type: "oauth", access: "ya29.old", refresh: "1//existing", expires: 1 },
    new AbortController().signal,
  );
  expect(refreshed.access).toBe("ya29.fresh");
  expect(refreshed.refresh).toBe("1//existing");
  expect(refreshed.expires).toBeGreaterThan(Date.now());
});
