import { expect, test } from "bun:test";
import { createMemoryOriginIdentityStore, createWorkspaceIngress, StoppedWorkspaceError } from "../src/ingress/index.ts";

function freePort() {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = server.port!;
  server.stop(true);
  return port;
}

for (const restored of [false, true]) {
  test(`${restored ? "restored" : "published"} preview checks stopped workspaces before HTTP and WebSocket backend resolution`, async () => {
    const port = freePort();
    const range = { start: port, end: port };
    const identities = createMemoryOriginIdentityStore();
    let running = !restored, resolves = 0, checks = 0;
    if (restored) await identities.assignedPort({ workspaceId: "workspace", appKey: "port-8080" }, range);
    const ingress = createWorkspaceIngress({
      hostname: "127.0.0.1", originPortRange: range, originIdentityStore: identities,
      workspaceName: () => "Stopped example",
      resolveWorkspace(id) { checks++; if (!running) throw new StoppedWorkspaceError(id); },
      resolveApp() { resolves++; return { kind: "fetch", fetch: () => new Response("workspace content") }; },
    });
    try {
      if (restored) { await ingress.initialize(); expect(checks).toBe(0); }
      else await ingress.publishPort("workspace", 8080);
      running = false;
      const origin = `http://127.0.0.1:${port}`;
      for (const method of ["GET", "HEAD", "POST"]) {
        const response = await fetch(origin, { method });
        expect(response.status).toBe(503);
        const body = await response.text();
        if (method !== "HEAD") {
          expect(body).toContain("This workspace is stopped");
          expect(body).toContain("Stopped example");
        }
        expect(ingress.inspect()[0]?.failureCategory).toBe("stopped_workspace");
        expect(ingress.inspect()[0]?.activeConnections).toBe(0);
      }
      const upgrade = await fetch(origin, { headers: {
        upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      } });
      expect(upgrade.status).toBe(503);
      expect(await upgrade.text()).toContain("This workspace is stopped");
      expect(resolves).toBe(0);
      expect(await identities.list()).toEqual([{ app: { workspaceId: "workspace", appKey: "port-8080" }, port, protocol: "http" }]);
      // Retained links recover at the same address after an explicit start.
      running = true;
      const recovered = await fetch(origin);
      expect(recovered.status).toBe(200);
      expect(await recovered.text()).toBe("workspace content");
      expect(resolves).toBe(1);
      expect(ingress.inspect()[0]?.failureCategory).toBeUndefined();
    } finally { await ingress.stopAll(); }
  });
}
