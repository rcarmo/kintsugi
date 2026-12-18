import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("ACP subprocess transport exchanges messages with a subprocess and owns its lifecycle", async () => {
  // Run on its own so a timeout can terminate the entire fixture.
  const fixture = fileURLToPath(new URL("./fixtures/stdio-exercise.ts", import.meta.url));
  const child = Bun.spawn([process.execPath, "--smol", fixture], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(12_000),
  });
  const [code, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`ACP fixture exited (${code})\n${error}`);
  expect(output).toContain("ACP stdio: approval round trip, reload, malformed reply, process exit/stderr and bounded close verified");
}, 15_000);
