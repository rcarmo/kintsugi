import { afterEach, describe, expect, test } from "bun:test";
import { GitHostingApiError, GitHostingRateLimitError } from "@kintsugi/core";
import { createGitHubRepository, listGitHubRepositoryOwners } from "../src/repository-create.ts";

const originalFetch = globalThis.fetch;

function stubFetch(handler: (url: URL, init?: RequestInit) => Response) {
  const requests: Array<{ url: URL; method: string; body?: unknown }> = [];
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url, method: init?.method ?? "GET", body });
    return handler(url, init);
  }, { preconnect: originalFetch.preconnect });
  return requests;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("GitHub repository creation", () => {
  test("lists the personal account first followed by organizations", async () => {
    const token = crypto.randomUUID();
    stubFetch((url) => {
      if (url.pathname === "/user") return Response.json({ login: "octocat" });
      if (url.pathname === "/user/orgs") return Response.json([{ login: "acme" }, { login: "widgets" }]);
      throw new Error(`unexpected ${url.href}`);
    });

    expect(await listGitHubRepositoryOwners(token)).toEqual([
      { id: "octocat", label: "octocat", kind: "personal" },
      { id: "acme", label: "acme", kind: "organization" },
      { id: "widgets", label: "widgets", kind: "organization" },
    ]);
  });

  test("creates a private personal repository via /user/repos", async () => {
    const token = crypto.randomUUID();
    const requests = stubFetch((url) => {
      if (url.pathname === "/user") return Response.json({ login: "octocat" });
      if (url.pathname === "/user/orgs") return Response.json([]);
      if (url.pathname === "/user/repos") {
        return Response.json({
          full_name: "octocat/my-app",
          clone_url: "https://github.com/octocat/my-app.git",
          private: true,
        }, { status: 201 });
      }
      throw new Error(`unexpected ${url.href}`);
    });

    const created = await createGitHubRepository({ owner: "octocat", name: "my-app", description: "Test app", private: true }, token);
    expect(created).toEqual({
      fullName: "octocat/my-app",
      cloneUrl: "https://github.com/octocat/my-app.git",
      private: true,
    });
    const post = requests.find((request) => request.method === "POST")!;
    expect(post.url.pathname).toBe("/user/repos");
    expect(post.body).toEqual({ name: "my-app", private: true, description: "Test app" });
  });

  test("creates an organization repository via /orgs/{org}/repos", async () => {
    const token = crypto.randomUUID();
    const requests = stubFetch((url) => {
      if (url.pathname === "/user") return Response.json({ login: "octocat" });
      if (url.pathname === "/user/orgs") return Response.json([{ login: "acme" }]);
      if (url.pathname === "/orgs/acme/repos") {
        return Response.json({
          full_name: "acme/shared-tool",
          clone_url: "https://github.com/acme/shared-tool.git",
          private: false,
        }, { status: 201 });
      }
      throw new Error(`unexpected ${url.href}`);
    });

    const created = await createGitHubRepository({ owner: "acme", name: "shared-tool", private: false }, token);
    expect(created).toEqual({
      fullName: "acme/shared-tool",
      cloneUrl: "https://github.com/acme/shared-tool.git",
      private: false,
    });
    const post = requests.find((request) => request.method === "POST")!;
    expect(post.url.pathname).toBe("/orgs/acme/repos");
    expect(post.body).toEqual({ name: "shared-tool", private: false });
  });

  test("surfaces GitHub validation and rate-limit errors", async () => {
    const token = crypto.randomUUID();
    stubFetch((url) => {
      if (url.pathname === "/user") return Response.json({ login: "octocat" });
      if (url.pathname === "/user/orgs") return Response.json([]);
      return Response.json({
        message: "Repository creation failed.",
        errors: [{ message: "name already exists on this account" }],
      }, { status: 422 });
    });

    await expect(createGitHubRepository({ owner: "octocat", name: "taken", private: true }, token)).rejects.toThrow(GitHostingApiError);
    await expect(createGitHubRepository({ owner: "octocat", name: "taken", private: true }, token)).rejects.toThrow("name already exists on this account");

    stubFetch((url) => {
      if (url.pathname === "/user") return Response.json({ login: "octocat" });
      if (url.pathname === "/user/orgs") return Response.json([]);
      return new Response("rate limit exceeded", { status: 429, headers: { "retry-after": "30" } });
    });
    await expect(createGitHubRepository({ owner: "octocat", name: "limited", private: true }, token)).rejects.toThrow(GitHostingRateLimitError);
  });
});
