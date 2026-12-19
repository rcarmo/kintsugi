import {
  createGitHostingCache,
  GitHostingApiError,
  GitHostingRateLimitError,
  parseGitHostingResponse,
  type CreatedGitHostingRepository,
  type CreateGitHostingRepositoryInput,
  type GitHostingRepositoryOwner,
} from "@kintsugi/core";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { githubHeaders } from "./auth.ts";

const loginSchema = Type.Object({ login: Type.String({ minLength: 1 }) });
const orgsResponseSchema = Type.Array(loginSchema);

const createdRepositorySchema = Type.Object({
  full_name: Type.String({ minLength: 1 }),
  clone_url: Type.String({ minLength: 1 }),
  private: Type.Boolean(),
});

const githubErrorSchema = Type.Object({
  message: Type.Optional(Type.String()),
  errors: Type.Optional(Type.Array(Type.Object({
    message: Type.Optional(Type.String()),
  }))),
});

const ownerCache = createGitHostingCache<GitHostingRepositoryOwner[]>(60_000);

function isRateLimited(response: Response, bodyText: string): boolean {
  return response.status === 429 || (response.status === 403 && (response.headers.get("x-ratelimit-remaining") === "0" || /rate limit/i.test(bodyText)));
}

function parseGitHubErrorBody(text: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Value.Check(githubErrorSchema, parsed)) return undefined;
    const details = (parsed.errors ?? []).map((entry) => entry.message?.trim() ?? "").filter(Boolean);
    if (details.length > 0) return details.join(". ");
    return parsed.message?.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function githubErrorMessage(response: Response, fallback: string): Promise<string> {
  const text = await response.text();
  if (isRateLimited(response, text)) throw new GitHostingRateLimitError(`GitHub request failed: ${response.status} ${text}`, response);
  const parsedMessage = parseGitHubErrorBody(text);
  if (parsedMessage) return parsedMessage;
  if (response.status === 401) return "GitHub rejected your token. Reconnect GitHub in Settings and try again.";
  if (response.status === 403) return "Your GitHub token doesn’t have permission to create repositories here.";
  return fallback;
}

async function fetchGitHubJson(url: URL, token: string): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { headers: githubHeaders(token) });
  } catch {
    throw new GitHostingApiError("Could not reach GitHub. Check your network and try again.", 502);
  }
  if (!response.ok) {
    const message = await githubErrorMessage(response, `GitHub request failed (${response.status}).`);
    throw new GitHostingApiError(message, response.status);
  }
  return response;
}

async function loadGitHubOwners(token: string): Promise<GitHostingRepositoryOwner[]> {
  const user = await parseGitHostingResponse(await fetchGitHubJson(new URL("https://api.github.com/user"), token), loginSchema);
  if (!user) throw new GitHostingApiError("GitHub returned an invalid user response.", 502);
  const owners: GitHostingRepositoryOwner[] = [{ id: user.login, label: user.login, kind: "personal" }];
  for (let page = 1; ; page++) {
    const url = new URL("https://api.github.com/user/orgs");
    url.searchParams.set("per_page", "100");
    url.searchParams.set("page", String(page));
    const orgs = await parseGitHostingResponse(await fetchGitHubJson(url, token), orgsResponseSchema);
    if (!orgs) throw new GitHostingApiError("GitHub returned an invalid organization list.", 502);
    owners.push(...orgs.map((org): GitHostingRepositoryOwner => ({ id: org.login, label: org.login, kind: "organization" })));
    if (orgs.length < 100) break;
  }
  return owners;
}

export function listGitHubRepositoryOwners(token: string): Promise<GitHostingRepositoryOwner[]> {
  return ownerCache({ token }, "owners", () => loadGitHubOwners(token));
}

export async function createGitHubRepository(input: CreateGitHostingRepositoryInput, token: string): Promise<CreatedGitHostingRepository> {
  const name = input.name.trim();
  if (!name) throw new GitHostingApiError("Enter a repository name.", 400);
  const description = input.description?.trim() || undefined;
  const owner = input.owner.trim();

  const owners = await listGitHubRepositoryOwners(token);
  const personal = owners.find((candidate) => candidate.kind === "personal");
  const isPersonal = !owner || (personal && personal.id.toLowerCase() === owner.toLowerCase());
  const endpoint = isPersonal
    ? "https://api.github.com/user/repos"
    : `https://api.github.com/orgs/${encodeURIComponent(owner)}/repos`;

  const headers = githubHeaders(token);
  headers.set("content-type", "application/json");
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ name, private: input.private, description }),
    });
  } catch {
    throw new GitHostingApiError("Could not reach GitHub. Check your network and try again.", 502);
  }

  if (!response.ok) {
    const message = await githubErrorMessage(response, `GitHub could not create the repository (${response.status}).`);
    throw new GitHostingApiError(message, response.status);
  }

  const created = await parseGitHostingResponse(response, createdRepositorySchema);
  if (!created) throw new GitHostingApiError("GitHub returned an invalid repository response.", 502);
  return {
    fullName: created.full_name,
    cloneUrl: created.clone_url,
    private: created.private,
  };
}
