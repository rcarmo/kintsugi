import {
  createGitHostingCache,
  GitHostingApiError,
  GitHostingRateLimitError,
  parseGitHostingResponse,
  readGitHostingCredentialFile,
  removeGitHostingCredentialFile,
  writeGitHostingCredentialFile,
  type CreatedGitHostingRepository,
  type CreateGitHostingRepositoryInput,
  type GitHostingProvider,
  type GitHostingRepository,
  type GitHostingRepositoryOwner,
  type GitHostingRepositorySearch,
  type GitHostingValidation,
} from "@kintsugi/core";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { gitLabKnownHosts } from "./host-keys.ts";

const tokenFile = "gitlab-token";
const apiBase = "https://gitlab.com/api/v4";

const namespacesResponseSchema = Type.Array(Type.Object({
  id: Type.Integer(),
  full_path: Type.String({ minLength: 1 }),
  kind: Type.String(),
}));

const createdProjectResponseSchema = Type.Object({
  path_with_namespace: Type.String({ minLength: 1 }),
  http_url_to_repo: Type.String({ minLength: 1 }),
  visibility: Type.Optional(Type.String()),
});

const gitLabErrorDetailSchema = Type.Union([
  Type.String(),
  Type.Array(Type.String()),
  Type.Record(Type.String(), Type.Union([Type.String(), Type.Array(Type.String())])),
]);

const gitLabErrorResponseSchema = Type.Object({
  message: Type.Optional(gitLabErrorDetailSchema),
  error: Type.Optional(Type.String()),
});

const namespaceCache = createGitHostingCache<GitHostingRepositoryOwner[]>(60_000);


const userResponseSchema = Type.Object({
  id: Type.Integer(),
  username: Type.String({ minLength: 1, pattern: "\\S" }),
  name: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  email: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  commit_email: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});

const projectsResponseSchema = Type.Array(Type.Object({
  path_with_namespace: Type.String(),
  description: Type.Union([Type.String(), Type.Null()]),
  visibility: Type.Optional(Type.String()),
  http_url_to_repo: Type.String(),
}));

function headers(token: string | undefined): Headers {
  const headers = new Headers({ accept: "application/json", "user-agent": "kintsugi" });
  if (token) headers.set("authorization", `Bearer ${token}`);
  return headers;
}

function optionalTrimmed(value: string | null | undefined): string | undefined {
  return value?.trim() || undefined;
}

export async function validateGitLabToken(token: string): Promise<GitHostingValidation> {
  const trimmed = token.trim();
  if (!trimmed) return { ok: false, message: "Enter a GitLab token." };

  let response: Response;
  try {
    response = await fetch(`${apiBase}/user`, { headers: headers(trimmed) });
  } catch {
    return { ok: false, message: "Could not reach GitLab. Check your network and try again." };
  }

  if (response.status === 401) return { ok: false, message: "GitLab rejected that token. Check that it is active and hasn’t expired." };
  if (response.status === 403) return { ok: false, message: "That token is missing the api scope. Create a new one with the link above." };
  if (!response.ok) return { ok: false, message: `GitLab token validation failed (${response.status}). Try again.` };

  const body = await parseGitHostingResponse(response, userResponseSchema);
  if (!body) return { ok: false, message: "GitLab returned an invalid user response. Try again." };
  const username = body.username.trim();
  const name = optionalTrimmed(body.name) ?? username;
  const email = optionalTrimmed(body.commit_email) ?? optionalTrimmed(body.email) ?? `${body.id}-${username}@users.noreply.gitlab.com`;
  return { ok: true, identity: { name, email } };
}

async function searchProjects(query: string, token: string | undefined, personal: boolean): Promise<GitHostingRepository[]> {
  const url = new URL(`${apiBase}/projects`);
  url.searchParams.set("search", query);
  url.searchParams.set("per_page", "25");
  url.searchParams.set("order_by", personal ? "last_activity_at" : "star_count");
  url.searchParams.set(personal ? "membership" : "visibility", personal ? "true" : "public");

  const response = await fetch(url, { headers: headers(token) });
  if (response.status === 429) throw new GitHostingRateLimitError(`GitLab project search failed: ${response.status}`, response);
  if (!response.ok) throw new Error(`GitLab project search failed: ${response.status} ${await response.text()}`);
  const projects = await parseGitHostingResponse(response, projectsResponseSchema);
  if (!projects) throw new Error("GitLab returned an invalid project search response");
  return projects.map((project) => ({
    fullName: project.path_with_namespace,
    description: project.description,
    private: project.visibility !== "public",
    cloneUrl: project.http_url_to_repo,
    personal,
  }));
}

/** Projects you are a member of first, then public gitlab.com projects. */
export async function searchGitLabProjects(query: string, token: string | undefined): Promise<GitHostingRepositorySearch> {
  const trimmed = query.trim();
  const [personal, publicProjects] = await Promise.all([
    token ? searchProjects(trimmed, token, true) : Promise.resolve([]),
    searchProjects(trimmed, token, false),
  ]);
  const seen = new Set(personal.map((project) => project.fullName.toLowerCase()));
  return { repositories: [...personal, ...publicProjects.filter((project) => !seen.has(project.fullName.toLowerCase()))] };
}

function parseGitLabErrorBody(text: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Value.Check(gitLabErrorResponseSchema, parsed)) return undefined;
    const message = parsed.message;
    if (Value.Check(Type.String(), message)) return message.trim() || undefined;
    if (Value.Check(Type.Array(Type.String()), message)) return message.map((item) => item.trim()).filter(Boolean).join(". ") || undefined;
    if (message) {
      const parts = Object.entries(message).flatMap(([field, detail]) => {
        const formatted = Value.Check(Type.String(), detail) ? detail.trim() : detail.map((item) => item.trim()).filter(Boolean).join(", ");
        return formatted ? [`${field} ${formatted}`] : [];
      });
      if (parts.length > 0) return parts.join(". ");
    }
    return parsed.error?.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function gitLabErrorMessage(response: Response, fallback: string): Promise<string> {
  const text = await response.text();
  if (response.status === 429) throw new GitHostingRateLimitError(`GitLab request failed: ${response.status} ${text}`, response);
  const parsedMessage = parseGitLabErrorBody(text);
  if (parsedMessage) return parsedMessage;
  if (response.status === 401) return "GitLab rejected your token. Reconnect GitLab in Settings and try again.";
  if (response.status === 403) return "Your GitLab token doesn’t have permission to create projects here.";
  return fallback;
}

async function loadGitLabNamespaces(token: string): Promise<GitHostingRepositoryOwner[]> {
  const owners: GitHostingRepositoryOwner[] = [];
  for (let page = 1; ; page++) {
    const url = new URL(`${apiBase}/namespaces`);
    url.searchParams.set("per_page", "100");
    url.searchParams.set("page", String(page));
    let response: Response;
    try {
      response = await fetch(url, { headers: headers(token) });
    } catch {
      throw new GitHostingApiError("Could not reach GitLab. Check your network and try again.", 502);
    }
    if (!response.ok) throw new GitHostingApiError(await gitLabErrorMessage(response, `GitLab request failed (${response.status}).`), response.status);
    const namespaces = await parseGitHostingResponse(response, namespacesResponseSchema);
    if (!namespaces) throw new GitHostingApiError("GitLab returned an invalid namespace list.", 502);
    owners.push(...namespaces.map((namespace): GitHostingRepositoryOwner => ({
      id: String(namespace.id),
      label: namespace.full_path,
      kind: namespace.kind === "user" ? "personal" : "organization",
    })));
    if (namespaces.length < 100) break;
  }
  return owners.sort((left, right) => (left.kind === "personal" ? -1 : right.kind === "personal" ? 1 : left.label.localeCompare(right.label)));
}

export function listGitLabNamespaces(token: string): Promise<GitHostingRepositoryOwner[]> {
  return namespaceCache({ token }, "namespaces", () => loadGitLabNamespaces(token));
}

export async function createGitLabProject(input: CreateGitHostingRepositoryInput, token: string): Promise<CreatedGitHostingRepository> {
  const name = input.name.trim();
  if (!name) throw new GitHostingApiError("Enter a repository name.", 400);
  const description = input.description?.trim() || undefined;
  const owner = input.owner.trim();
  const namespaceId = owner && /^\d+$/.test(owner) ? Number(owner) : undefined;

  const requestHeaders = headers(token);
  requestHeaders.set("content-type", "application/json");
  let response: Response;
  try {
    response = await fetch(`${apiBase}/projects`, {
      method: "POST",
      headers: requestHeaders,
      body: JSON.stringify({
        name,
        visibility: input.private ? "private" : "public",
        namespace_id: namespaceId,
        description,
      }),
    });
  } catch {
    throw new GitHostingApiError("Could not reach GitLab. Check your network and try again.", 502);
  }

  if (!response.ok) {
    throw new GitHostingApiError(await gitLabErrorMessage(response, `GitLab could not create the project (${response.status}).`), response.status);
  }

  const created = await parseGitHostingResponse(response, createdProjectResponseSchema);
  if (!created) throw new GitHostingApiError("GitLab returned an invalid project response.", 502);
  return {
    fullName: created.path_with_namespace,
    cloneUrl: created.http_url_to_repo,
    private: created.visibility !== "public",
  };
}

export const gitLabProvider: GitHostingProvider = {
  id: "gitlab",
  label: "GitLab",
  gitHost: "gitlab.com",
  gitUsername: "oauth2",
  tokenEnvVar: "GITLAB_TOKEN",
  tokenEnvAliases: [],
  tokenHosts: ["gitlab.com"],
  sshKnownHosts: gitLabKnownHosts,
  connectForm: {
    instructionsHtml: `<p><a class="settings-link" href="https://gitlab.com/-/user_settings/personal_access_tokens?name=Kintsugi&amp;scopes=api,write_repository" target="_blank" rel="noopener noreferrer">Create a GitLab token</a>. The name and scopes are filled in for you.</p>
    <p>Paste the token below.</p>`,
    tokenPlaceholder: "Paste your GitLab token",
  },
  credential() {
    const token = readGitHostingCredentialFile(tokenFile);
    return token ? { token } : undefined;
  },
  saveCredential(credential) {
    writeGitHostingCredentialFile(tokenFile, `${credential.token.trim()}\n`);
  },
  clearCredential() {
    removeGitHostingCredentialFile(tokenFile);
  },
  workspaceEnv: () => ({}),
  validateCredential: (credential) => validateGitLabToken(credential.token),
  searchRepositories: (query, credential) => searchGitLabProjects(query, credential?.token),
  ownerLabel: "Namespace",
  listRepositoryOwners: (credential) => listGitLabNamespaces(credential.token),
  createRepository: (input, credential) => createGitLabProject(input, credential.token),
};
