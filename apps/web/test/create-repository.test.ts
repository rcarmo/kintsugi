import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { gitHostingProvider, saveGitHostingCredential } from "@kintsugi/git-hosting";
import { listWorkspaceTemplates } from "@kintsugi/workspace-templates";
import { createTestApp, temporaryKintsugiDataDir } from "./support/test-web-app.ts";

const originalFetch = globalThis.fetch;
const dataDir = temporaryKintsugiDataDir();
let previousGhToken: string | undefined;

beforeEach(async () => {
  previousGhToken = process.env.GH_TOKEN;
  delete process.env.GH_TOKEN;
  await dataDir.setUp();
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  if (previousGhToken === undefined) delete process.env.GH_TOKEN;
  else process.env.GH_TOKEN = previousGhToken;
  await dataDir.tearDown();
});

function createRequest(body: { owner: string; name: string; description?: string; private: boolean }) {
  return new Request("http://localhost/workspace-templates/new-repo/github", { method: "POST", headers: { accept: "application/json", "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify(body) });
}

describe("Create new repository from New Workspace", () => {
  test("creates a private repository and workspace template", async () => {
    const token = crypto.randomUUID();
    saveGitHostingCredential(gitHostingProvider("github"), { token });

    let createdPayload: unknown;
    globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/user") return Response.json({ login: "octocat" });
      if (url.pathname === "/user/orgs") return Response.json([{ login: "acme" }]);
      if (url.pathname === "/orgs/acme/repos" && init?.method === "POST") {
        createdPayload = JSON.parse(String(init.body));
        return Response.json({
          full_name: "acme/brand-new",
          clone_url: "https://github.com/acme/brand-new.git",
          private: true,
        }, { status: 201 });
      }
      throw new Error(`unexpected fetch ${url.href}`);
    }, { preconnect: originalFetch.preconnect });

    const { app } = createTestApp();
    const submitResponse = await app.fetch(createRequest({
      owner: "acme",
      name: "brand-new",
      private: true,
      description: "Fresh project",
    }));
    expect(submitResponse.status).toBe(200);
    expect(createdPayload).toEqual({ name: "brand-new", private: true, description: "Fresh project" });

    const { workspaceTemplates } = await listWorkspaceTemplates();
    expect(workspaceTemplates).toHaveLength(1);
    expect(workspaceTemplates[0]!.gitUrl).toBe("https://github.com/acme/brand-new.git");
    expect(workspaceTemplates[0]!.name).toBe("brand-new");

  });

  test("returns a repository error when provider rejects repository creation", async () => {
    const token = crypto.randomUUID();
    saveGitHostingCredential(gitHostingProvider("github"), { token });

    globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0]) => {
      const url = new URL(String(input));
      if (url.pathname === "/user") return Response.json({ login: "octocat" });
      if (url.pathname === "/user/orgs") return Response.json([]);
      return Response.json({ message: "Validation Failed", errors: [{ message: "name already exists on this account" }] }, { status: 422 });
    }, { preconnect: originalFetch.preconnect });

    const { app } = createTestApp();
    const submitResponse = await app.fetch(createRequest({
      owner: "octocat",
      name: "duplicate",
      private: true,
    }));
    expect(submitResponse.status).toBe(422);
    expect(await submitResponse.text()).toContain("name already exists on this account");
    expect((await listWorkspaceTemplates()).workspaceTemplates).toHaveLength(0);
  });
});
