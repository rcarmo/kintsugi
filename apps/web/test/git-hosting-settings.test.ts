import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverGitHubToken, setGitHubToken } from "@kintsugi/core";
import { handleGitHostingSettingsRequest } from "../src/server/settings/git-hosting.ts";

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
