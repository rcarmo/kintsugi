import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverGitHubToken, setGitHubToken } from "@kintsugi/core";
import { handleGitHostingSettingsRequest } from "../src/server/settings/git-hosting.ts";
import { handleSettingsPageRequest } from "../src/server/settings/page.ts";

const gitHubIdentity = { id: 1, login: "fixture", name: "Fixture", email: "fixture@example.invalid" };

function post(path: string, body?: URLSearchParams): Request {
  return new Request(new URL(path, "http://localhost"), { method: "POST", body });
}

function mutateGitHub(path: string, token?: string) {
  const url = new URL(path, "http://localhost");
  return handleGitHostingSettingsRequest(post(path, token ? new URLSearchParams({ token }) : undefined), url);
}

test("GitHub token replacement retains the old credential until validation succeeds", async () => {
  const data = await mkdtemp(join(tmpdir(), "kintsugi-github-replace-"));
  const oldData = process.env.KINTSUGI_DATA_DIR, originalFetch = globalThis.fetch;
  const validationStarted = Promise.withResolvers<void>();
  const invalid = Promise.withResolvers<Response>();
  const connect = (token: string) => {
    const url = new URL("http://localhost/settings/git-hosting/github/connect");
    return handleGitHostingSettingsRequest(new Request(url, { method: "POST", body: new URLSearchParams({ token }) }), url);
  };
  process.env.KINTSUGI_DATA_DIR = data;
  globalThis.fetch = Object.assign(async (target: Parameters<typeof fetch>[0], init?: RequestInit) => {
    expect(String(target)).toBe("https://api.github.com/user");
    if (new Headers(init?.headers).get("authorization") === "Bearer fixture-bad") {
      validationStarted.resolve();
      return invalid.promise;
    }
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-new");
    return Response.json({ id: 1, login: "fixture", name: "Fixture", email: "fixture@example.invalid" });
  }, { preconnect: originalFetch.preconnect });
  try {
    setGitHubToken("fixture-old");
    const failed = connect("fixture-bad");
    await validationStarted.promise;
    expect(discoverGitHubToken()).toBe("fixture-old");
    invalid.resolve(new Response(null, { status: 401 }));
    expect((await failed)?.status).toBe(200);
    expect(discoverGitHubToken()).toBe("fixture-old");

    expect((await connect("fixture-new"))?.status).toBe(200);
    expect(discoverGitHubToken()).toBe("fixture-new");
    const workspace = join(data, "workspace");
    expect(await readdir(workspace)).toEqual(["github-token"]);
    expect((await stat(join(workspace, "github-token"))).mode & 0o777).toBe(0o600);
  } finally {
    globalThis.fetch = originalFetch;
    if (oldData === undefined) delete process.env.KINTSUGI_DATA_DIR;
    else process.env.KINTSUGI_DATA_DIR = oldData;
    await rm(data, { force: true, recursive: true });
  }
});

test("the latest GitHub credential save wins when validations complete out of order", async () => {
  const data = await mkdtemp(join(tmpdir(), "kintsugi-github-save-race-"));
  const oldData = process.env.KINTSUGI_DATA_DIR, originalFetch = globalThis.fetch;
  const pending = new Map<string, ReturnType<typeof Promise.withResolvers<Response>>>();
  process.env.KINTSUGI_DATA_DIR = data;
  globalThis.fetch = Object.assign(async (_target: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const token = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    const validation = pending.get(token);
    expect(validation).toBeDefined();
    return validation!.promise;
  }, { preconnect: originalFetch.preconnect });
  try {
    setGitHubToken("fixture-old");
    pending.set("fixture-first", Promise.withResolvers<Response>());
    pending.set("fixture-second", Promise.withResolvers<Response>());
    const first = mutateGitHub("/settings/git-hosting/github/connect", "fixture-first");
    await Promise.resolve();
    const second = mutateGitHub("/settings/git-hosting/github/connect", "fixture-second");
    await Promise.resolve();

    pending.get("fixture-second")!.resolve(Response.json({ ...gitHubIdentity, login: "second" }));
    expect((await second)?.status).toBe(200);
    expect(discoverGitHubToken()).toBe("fixture-second");

    pending.get("fixture-first")!.resolve(Response.json({ ...gitHubIdentity, login: "first" }));
    expect((await first)?.status).toBe(200);
    expect(discoverGitHubToken()).toBe("fixture-second");
  } finally {
    globalThis.fetch = originalFetch;
    if (oldData === undefined) delete process.env.KINTSUGI_DATA_DIR;
    else process.env.KINTSUGI_DATA_DIR = oldData;
    await rm(data, { force: true, recursive: true });
  }
});

test("disconnect fences a pending GitHub token validation", async () => {
  const data = await mkdtemp(join(tmpdir(), "kintsugi-github-disconnect-race-"));
  const oldData = process.env.KINTSUGI_DATA_DIR, originalFetch = globalThis.fetch;
  const validationStarted = Promise.withResolvers<void>();
  const validation = Promise.withResolvers<Response>();
  process.env.KINTSUGI_DATA_DIR = data;
  globalThis.fetch = Object.assign(async () => {
    validationStarted.resolve();
    return validation.promise;
  }, { preconnect: originalFetch.preconnect });
  try {
    setGitHubToken("fixture-old");
    const save = mutateGitHub("/settings/git-hosting/github/connect", "fixture-new");
    await validationStarted.promise;
    expect((await mutateGitHub("/settings/git-hosting/github/disconnect"))?.status).toBe(200);
    expect(discoverGitHubToken()).toBeUndefined();

    validation.resolve(Response.json(gitHubIdentity));
    expect((await save)?.status).toBe(200);
    expect(discoverGitHubToken()).toBeUndefined();
  } finally {
    globalThis.fetch = originalFetch;
    if (oldData === undefined) delete process.env.KINTSUGI_DATA_DIR;
    else process.env.KINTSUGI_DATA_DIR = oldData;
    await rm(data, { force: true, recursive: true });
  }
});

test("reset fences a pending GitHub token validation before asynchronous work", async () => {
  const data = await mkdtemp(join(tmpdir(), "kintsugi-github-reset-race-"));
  const oldData = process.env.KINTSUGI_DATA_DIR, originalFetch = globalThis.fetch;
  const validationStarted = Promise.withResolvers<void>();
  const validation = Promise.withResolvers<Response>();
  process.env.KINTSUGI_DATA_DIR = data;
  globalThis.fetch = Object.assign(async () => {
    validationStarted.resolve();
    return validation.promise;
  }, { preconnect: originalFetch.preconnect });
  try {
    setGitHubToken("fixture-old");
    const save = mutateGitHub("/settings/git-hosting/github/connect", "fixture-new");
    await validationStarted.promise;

    const url = new URL("/settings/reset", "http://localhost");
    const reset = handleSettingsPageRequest(post("/settings/reset"), url, { renderModelPickerUpdates: async () => "" });
    await reset;
    expect(discoverGitHubToken()).toBeUndefined();

    validation.resolve(Response.json(gitHubIdentity));
    expect((await save)?.status).toBe(200);
    expect(discoverGitHubToken()).toBeUndefined();
  } finally {
    globalThis.fetch = originalFetch;
    if (oldData === undefined) delete process.env.KINTSUGI_DATA_DIR;
    else process.env.KINTSUGI_DATA_DIR = oldData;
    await rm(data, { force: true, recursive: true });
  }
});
