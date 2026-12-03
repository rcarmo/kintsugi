import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { streamWorkspaceSnapshot } from "./workspace-snapshot-stream.ts";

async function withSocket(handler: RequestListener, testSnapshot: (socket: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "workspace-snapshot-"));
  const socket = join(directory, "docker.sock");
  const server = createServer(handler);
  try {
    await once(server.listen(socket), "listening");
    await testSnapshot(socket);
  } finally {
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    await rm(directory, { recursive: true, force: true });
  }
}

const destination = new URLSearchParams({ fromSrc: "-", repo: "private-snapshot", tag: "test", changes: "LABEL test.snapshot" });

test("the import receives the archive before export finishes, then waits for Docker's result", async () => {
  const firstChunkArrived = Promise.withResolvers<void>();
  let received = "";
  let route = "";
  await withSocket((request, reply) => {
    if (request.url === "/containers/workspace/export") {
      reply.write("first\n");
      void firstChunkArrived.promise.then(() => reply.end("last\n"));
    } else {
      route = request.url!;
      request.once("data", firstChunkArrived.resolve);
      void text(request).then(body => {
        received = body;
        reply.end('{"status":"sha256:snapshot"}\n');
      });
    }
  }, async socket => {
    await streamWorkspaceSnapshot(socket, "workspace", destination, 2000);
    expect(route).toBe(`/images/create?${destination}`);
    expect(received).toBe("first\nlast\n");
  });
});

test("an export HTTP failure does not start the import", async () => {
  const routes: string[] = [];
  await withSocket((request, reply) => {
    routes.push(request.url!);
    reply.writeHead(500).end("broken archive");
  }, async socket => {
    await expect(streamWorkspaceSnapshot(socket, "workspace", destination, 2000)).rejects.toThrow("Could not export the parked workspace (HTTP 500)");
    expect(routes).toEqual(["/containers/workspace/export"]);
  });
});

test("Docker can return an import failure inside an HTTP 200 response", () => withSocket((request, reply) => {
  if (request.method === "GET") reply.end("archive");
  else {
    request.resume();
    request.once("end", () => reply.end('{"status":"unpacking"}\n{"error":"no space left on device"}\n'));
  }
}, async socket => {
  await expect(streamWorkspaceSnapshot(socket, "workspace", destination, 2000)).rejects.toThrow("Could not import the private workspace image: no space left on device");
}));

test("a stalled export closes both streams instead of leaving a partial import open", async () => {
  const exportClosed = Promise.withResolvers<void>();
  const importClosed = Promise.withResolvers<void>();
  await withSocket((request, reply) => {
    if (request.method === "GET") {
      reply.once("close", exportClosed.resolve);
      reply.write("first fragment");
    } else {
      reply.once("close", importClosed.resolve);
      request.resume();
    }
  }, async socket => {
    await expect(streamWorkspaceSnapshot(socket, "workspace", destination, 300)).rejects.toThrow("transferring the parked workspace archive");
    await Promise.all([exportClosed.promise, importClosed.promise]);
  });
});

test("the overall deadline cancels a stalled import and names the operation", async () => {
  const closed = Promise.withResolvers<void>();
  await withSocket((request, reply) => {
    if (request.method === "GET") reply.end("archive");
    else {
      request.resume();
      request.once("end", () => reply.once("close", closed.resolve));
    }
  }, async socket => {
    await expect(streamWorkspaceSnapshot(socket, "workspace", destination, 200)).rejects.toThrow("waiting for Docker to finish importing the workspace image");
    await closed.promise;
  });
});
