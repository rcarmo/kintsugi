// Real, disposable System/Docker integration. Never targets an existing installation.
// Requires locally built app + System images; creates and cleans its own containers/volume.
import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { parseArgs } from "node:util";
import type { JsonObject } from "@kintsugi/core";

const { values } = parseArgs({ options: { app: { type: "string", default: "kintsugi-release:local" }, system: { type: "string", default: "kintsugi-system:release-local" }, workspace: { type: "string" }, "release-updates": { type: "boolean", default: false }, "installer-system": { type: "string" }, "expect-aot": { type: "boolean", default: false }, "aot-baseline-app": { type: "string" }, "aot-baseline-workspace": { type: "string" } } });
const baselineApp = values["aot-baseline-app"];
const baselineWorkspace = values["aot-baseline-workspace"];
if ((baselineApp || baselineWorkspace) && (!baselineApp || !baselineWorkspace || !values.workspace || values["release-updates"] || values["installer-system"])) {
  throw new Error("AOT verification needs both baseline image inputs and --workspace; other update checks must run separately.");
}
if (baselineWorkspace && !/^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*$/.test(baselineWorkspace)) {
  throw new Error("Use a local tagged workspace image for the AOT baseline.");
}
const name = `kintsugi-release-integration-${crypto.randomUUID().slice(0, 8)}`;
const volume = name;
const fixtureApp = `${name}:app`;
const fixtureBaseline = `${name}:baseline`;
const localBaseline = `${name}:baseline-source`;
const hostPort = 35000 + Math.floor(Math.random() * 4000);
const directory = await mkdtemp(join(tmpdir(), "kintsugi-release-system-"));
async function run(args: string[], input?: string) {
  const child = Bun.spawn(args, { stdin: input === undefined ? "ignore" : new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe" });
  const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (exit !== 0) throw new Error(`Integration command ${args[0]} ${args[1]} failed (${exit})${args.includes("-e") ? ": details suppressed for credential safety" : `: ${stderr.slice(0, 800)}`}`);
  return stdout.trim();
}
const exec = (...args: string[]) => run(["docker", "exec", name, ...args]);
const containment = ["--memory=4g", "--memory-swap=4g", "--cpus=2", "--pids-limit=4096"];
async function until(check: () => Promise<boolean>, label: string, milliseconds = 180_000) {
  const end = Date.now() + milliseconds;
  while (Date.now() < end) {
    if (await check()) return;
    if (await run(["docker", "inspect", "--format", "{{.State.Running}}", name]) !== "true") throw new Error(`Disposable System exited while waiting for ${label}`);
    await Bun.sleep(500);
  }
  throw new Error(`Timed out: ${label}`);
}
try {
  const preloads: unknown = JSON.parse(await run(["docker", "image", "inspect", "--format", '{{index .Config.Labels "eagerly-preload"}}', values.app!]));
  if (!Value.Check(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }), preloads)) throw new Error("App image must declare its baked workspace image, or use an image built by this repository");
  const workspaceImage = values.workspace ?? preloads[0]!;
  // Start only dockerd for preloading, as in the existing System bootstrap test.
  await run(["docker", "run", "-d", "--name", name, ...containment, "--privileged", "--cgroupns=host", "--tmpfs", "/run", "--mount", `source=${volume},target=/data`, "--entrypoint", "/usr/local/bin/kintsugi-dockerd", values.system!, "dockerd"]);
  await until(async () => (await exec("docker", "info").then(() => true, () => false)), "inner Docker daemon");
  const images = new Set([values.app!, workspaceImage]);
  if (baselineApp && baselineWorkspace) {
    // docker save/load preserves tags, not the pulled manifest digest reference.
    await run(["docker", "tag", baselineApp, localBaseline]);
    images.add(localBaseline);
    images.add(baselineWorkspace);
  }
  const save = Bun.spawn(["docker", "save", ...images], { stdout: "pipe", stderr: "pipe" });
  const load = Bun.spawn(["docker", "exec", "-i", name, "docker", "load"], { stdin: save.stdout, stdout: "pipe", stderr: "pipe" });
  const outputs = await Promise.all([save.exited, load.exited, new Response(save.stderr).text(), new Response(load.stderr).text(), new Response(load.stdout).text()]);
  assert.equal(outputs[0], 0, "image save"); assert.equal(outputs[1], 0, "inner image load");
  // These are local, preloaded images, not registry releases: suppress eager pulls in this disposable fixture.
  await run(["docker", "exec", "-i", name, "docker", "build", "-t", fixtureApp, "-"], `FROM ${values.app}\nLABEL eagerly-preload="[]"\n`);
  if (baselineApp && baselineWorkspace) {
    // v0.14.0 pins a registry digest; point the disposable derivative at the
    // same workspace image loaded under its local tag. Its runtime stays unchanged.
    await run(["docker", "exec", "-i", name, "docker", "build", "-t", fixtureBaseline, "-"], `FROM ${localBaseline}\nLABEL eagerly-preload="[]"\nRUN printf '%s\\n' '${baselineWorkspace}' > /app/.kintsugi-default-workspace-image\n`);
  }
  await run(["docker", "stop", "--time", "60", name]); await run(["docker", "rm", name]);
  await run(["docker", "run", "-d", "--name", name, ...containment, "--privileged", "--cgroupns=host", "--tmpfs", "/run", "--publish", `127.0.0.1:${hostPort}:3443`, "--publish", `127.0.0.1:${hostPort + 1}:3080`, "--mount", `source=${volume},target=/data`, values.system!, "--app-image", baselineApp ? fixtureBaseline : fixtureApp, "--access-mode", "localhost"]);
  const localPort = Number(await run(["docker", "inspect", "--format", '{{(index (index .HostConfig.PortBindings "3080/tcp") 0).HostPort}}', name]));
  await until(async () => (await exec("bun", "-e", `const r=await fetch("http://127.0.0.1:3001/access",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({mode:"localhost",localPort:${localPort}})});process.exit(r.ok?0:1);`).then(() => true, () => false)), "installer local-port registration");
  await until(async () => {
    const state = JSON.parse(await exec("bun", "-e", 'console.log(JSON.stringify(await (await fetch("http://127.0.0.1:3001/status")).json()))'));
    if (state.state === "failed") throw new Error(`Packaged System startup failed: ${state.failure ?? "see fixture logs"}`);
    return state.healthy === true;
  }, "real System app health");
  console.log("PASS: packaged System entrypoint and real app /up are healthy without a source-checkout mount");
  const mappingTemplate = '{{range $port, $bindings := .HostConfig.PortBindings}}{{if ne $port "3080/tcp"}}{{range $bindings}}{{.HostIp}}:{{.HostPort}}:{{$port}}{{println}}{{end}}{{end}}{{end}}';
  const mapping = await run(["docker", "inspect", "--format", mappingTemplate, name]);
  async function api(path: string, method = "GET", body = "") {
    const code = `const r=await fetch(${JSON.stringify(`http://127.0.0.1:3001${path}`)},{method:${JSON.stringify(method)},headers:{"content-type":"application/json"},${method === "GET" ? "" : `body:${JSON.stringify(body)},`}});console.log(JSON.stringify({status:r.status,body:await r.json()}));`;
    return JSON.parse(await exec("bun", "-e", code));
  }
  const appCommand = () => exec("docker", "top", "kintsugi", "-eo", "pid,args");
  const aotAppCommand = /^\s*\d+\s+bun --aot-program-file \/app\/apps\/web\/main\.aot(?: |$)/m;
  // Check the running processes: missing AOT files must not make the release
  // gate green by silently falling back to the source entrypoints.
  if (values["expect-aot"] || baselineApp) {
    assert.match(await run(["docker", "top", name, "-eo", "pid,args"]), /^\s*\d+\s+bun --aot-program-file \/opt\/kintsugi-system\/supervisor\.aot(?: |$)/m, "System did not run the AOT program");
  }
  if (values["expect-aot"] && !baselineApp) {
    assert.match(await appCommand(), aotAppCommand, "release App did not run the AOT program");
    console.log("PASS: packaged App and System are running their AOT programs");
  }
  if (baselineApp) {
    const normalAppCommand = /^\s*\d+\s+bun run apps\/web\/src\/server\/main\.ts(?: |$)/m;
    assert.match(await appCommand(), normalAppCommand, "baseline App must run without AOT");
    const currentApp = () => exec("docker", "inspect", "--format", "{{.Image}}", "kintsugi");
    const baselineId = await currentApp();
    const candidateId = await exec("docker", "image", "inspect", "--format", "{{.Id}}", fixtureApp);
    assert.notEqual(candidateId, baselineId);

    const origin = `http://kintsugi.localhost:${localPort}`;
    async function appRequest(path: string, payload?: JsonObject): Promise<Response> {
      return fetch(`http://127.0.0.1:${localPort}${path}`, {
        method: payload ? "POST" : "GET",
        signal: AbortSignal.timeout(10_000),
        headers: { accept: "application/json", "content-type": "application/json", host: new URL(origin).host, origin },
        body: payload ? JSON.stringify(payload) : undefined,
      });
    }
    // Check the live workspace over the App API, then use its disposable
    // container only to read the marker written by the actual terminal command.
    async function createWorkspace(title: string): Promise<string> {
      const created = await appRequest("/workspaces", { source: { type: "empty" }, title });
      if (created.status !== 202) throw new Error(`Workspace creation returned HTTP ${created.status}: ${(await created.text()).slice(0, 800)}`);
      return Value.Parse(Type.Object({ workspace: Type.Object({ id: Type.String({ pattern: "^[a-zA-Z0-9_-]+$" }) }) }), await created.json()).workspace.id;
    }
    const workspaceId = await createWorkspace("AOT upgrade fixture");
    const workspacePath = `/workspaces/${workspaceId}`;
    const snapshotSchema = Type.Object({ workspace: Type.Object({
      phase: Type.Object({ kind: Type.String(), status: Type.Optional(Type.String()) }),
      workViews: Type.Optional(Type.Array(Type.Object({ reference: Type.Object({ type: Type.String(), terminalId: Type.Optional(Type.String()) }) }))),
    }) });
    const readWorkspace = async (id: string) => {
      const response = await appRequest(`/workspaces/${id}`);
      if (!response.ok) throw new Error(`Workspace API returned HTTP ${response.status}`);
      return Value.Parse(snapshotSchema, await response.json()).workspace;
    };
    async function waitForWorkspace(id: string, label: string, terminalId?: string) {
      await until(async () => {
        const state = await readWorkspace(id);
        if (state.phase.status === "failed") throw new Error(`Workspace provisioning failed: ${label}`);
        if (state.phase.kind !== "runningPhase") return false;
        if (terminalId) assert(state.workViews?.some(({ reference }) => reference.type === "terminal" && reference.terminalId === terminalId), "Terminal view was not retained");
        return true;
      }, label, 300_000);
    }
    await waitForWorkspace(workspaceId, "v0.14.0 workspace");
    const container = await exec("docker", "ps", "-q", "--filter", `label=com.kintsugi.workspace-id=${workspaceId}`);
    assert.match(container, /^[a-f0-9]{12,64}$/);
    const marker = "/work/aot-ci-retained.txt";
    const terminal = await appRequest(`${workspacePath}/commands/terminal.create`, {
      title: "AOT retained terminal", cwd: "/work", command: `printf '%s\\n' retained > ${marker}; exec bash`,
    });
    if (!terminal.ok) throw new Error(`Terminal creation returned HTTP ${terminal.status}: ${(await terminal.text()).slice(0, 800)}`);
    const terminalId = Value.Parse(Type.Object({ command: Type.Object({ workView: Type.Object({ type: Type.Literal("terminal"), terminalId: Type.String() }) }) }), await terminal.json()).command.workView.terminalId;
    const markerIsRetained = () => exec("docker", "exec", container, "cat", marker).then(text => text === "retained", () => false);
    await until(markerIsRetained, "terminal executes in the real workspace");
    const terminalSession = `=kintsugi-process-${terminalId}`;
    const checkTerminalSession = () => exec("docker", "exec", "--user", "agent", container, "tmux", "-N", "has-session", "-t", terminalSession);
    await checkTerminalSession();

    async function waitForApp(image: string, label: string) {
      await until(async () => {
        const { body } = await api("/status");
        if (body.failure && !body.busy) throw new Error(`${label}: ${body.failure}`);
        return body.healthy && !body.busy && body.currentImage === image;
      }, label);
      assert.equal(await currentApp(), image);
    }
    assert.equal((await api("/update", "POST", JSON.stringify({ image: candidateId }))).status, 202);
    await waitForApp(candidateId, "AOT App update");
    assert.match(await appCommand(), aotAppCommand, "candidate App did not run the AOT program");
    await waitForWorkspace(workspaceId, "workspace after AOT update", terminalId);
    assert(await markerIsRetained(), "workspace data lost during AOT update");
    await checkTerminalSession();
    for (const path of ["/up", "/openapi.json", "/drawio/vendor/index.html"]) assert.equal((await appRequest(path)).status, 200, path);
    const aotWorkspace = await createWorkspace("Created under AOT");
    assert.notEqual(aotWorkspace, workspaceId);
    await waitForWorkspace(aotWorkspace, "new workspace under AOT");

    assert.equal((await api("/rollback", "POST", "{}")).status, 202);
    await waitForApp(baselineId, "v0.14.0 App rollback");
    assert.match(await appCommand(), normalAppCommand, "rollback must restore the normal-runtime App");
    await waitForWorkspace(workspaceId, "workspace after rollback", terminalId);
    await waitForWorkspace(aotWorkspace, "AOT-created workspace after rollback");
    assert(await markerIsRetained(), "workspace data lost during rollback");
    await checkTerminalSession();
    console.log("PASS: AOT System boot, v0.14.0 → AOT → v0.14.0 App replacement, retained workspace file, terminal view and tmux session");
  }
  if (values["release-updates"]) {
    assert.equal((await api("/release/source")).status, 200);
    assert.equal((await api("/release/prepare", "POST", JSON.stringify({ reference: "https://bad.example/app" }))).status, 400);
    const credentials = await api("/release/registry", "POST", JSON.stringify({ username: "fixture-user", token: "fixture-token" }));
    assert.deepEqual(credentials.body, { configured: true });
    assert.equal(await exec("stat", "-c", "%a", "/data/supervisor/docker-auth/config.json"), "600");
    assert.equal(await exec("stat", "-c", "%a", "/data/supervisor/docker-auth"), "700");
    assert.equal((await api("/release/registry")).body.configured, true);
    assert.equal((await api("/release/registry", "DELETE", "{}")).body.configured, false);
    const initial = JSON.parse(await exec("bun", "-e", 'console.log(JSON.stringify(await (await fetch("http://127.0.0.1:3001/status")).json()))')).currentImage;
    const second = `${name}:second`;
    await run(["docker", "exec", "-i", name, "docker", "build", "-t", second, "-"], `FROM ${fixtureApp}\nLABEL org.opencontainers.image.revision="fixture-second"\n`);
    const secondId = await exec("docker", "image", "inspect", "--format", "{{.Id}}", second);
    assert.notEqual(secondId, initial);
    await exec("bun", "-e", `const r=await fetch("http://127.0.0.1:3001/update",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({image:${JSON.stringify(secondId)}})});if(r.status!==202)throw new Error("Update rejected");`);
    await until(async () => {
      const state = JSON.parse(await exec("bun", "-e", 'console.log(JSON.stringify(await (await fetch("http://127.0.0.1:3001/status")).json()))'));
      return state.healthy && !state.busy && state.currentImage === secondId && state.previousImage === initial;
    }, "second app version is healthy with recorded rollback image");
    assert.equal((await api("/rollback", "POST", "{}")).status, 202);
    await until(async () => {
      const state = JSON.parse(await exec("bun", "-e", 'console.log(JSON.stringify(await (await fetch("http://127.0.0.1:3001/status")).json()))'));
      return state.healthy && !state.busy && state.currentImage === initial && state.previousImage === secondId;
    }, "rollback restores the first app image");
    console.log("PASS: release source validation, private registry credential isolation, two-version pinned app replacement and rollback");
  }
  if (values["installer-system"]) {
    assert.equal((await api("/release/registry", "POST", JSON.stringify({ username: "fixture-user", token: "fixture-token" }))).status, 200);
    const originalSystem = await run(["docker", "inspect", "--format", "{{.Image}}", name]);
    const originalApp = JSON.parse(await exec("bun", "-e", 'console.log(JSON.stringify(await (await fetch("http://127.0.0.1:3001/status")).json()))')).currentImage;
    const installerApp = `${name}:installer-app`;
    await run(["docker", "exec", "-i", name, "docker", "build", "-t", installerApp, "-"], `FROM ${fixtureApp}\nLABEL org.opencontainers.image.revision="installer-second"\n`);
    const installerAppId = await exec("docker", "image", "inspect", "--format", "{{.Id}}", installerApp);
    await exec("bun", "-e", 'await Bun.write("/data/app/update.json",JSON.stringify({releaseMode:"custom",releaseSource:{appRepository:"ghcr.io/example/fixture-app",systemRepository:"ghcr.io/example/fixture-system"}}));');
    const script = (await Bun.file(new URL("./install.sh", import.meta.url)).text())
      .replace("system_name=kintsugi-system", `system_name=${name}`)
      .replace('{ [ -t 0 ]; } 2>/dev/null <"$prompt_input"', "true")
      .replace('IFS= read -r -t 120 "$1" <"$prompt_input"', 'if [ "$1" = answer ]; then answer=yes; else exit 2; fi')
      .replace("run_root mkdir -p /etc/modules-load.d", "mkdir -p /etc/modules-load.d")
      .replace("run_root tee /etc/modules-load.d", "tee /etc/modules-load.d")
      .replaceAll("/etc/modules-load.d", `${directory}/modules`);
    const path = join(directory, "install.sh"); await Bun.write(path, script);
    await run(["bash", path, "--action", "update", "--system-image", values["installer-system"], "--app-image", installerApp, "--tailscale-hostname", "integration-cloud"]);
    assert.equal(await run(["docker", "inspect", "--format", "{{.Config.Hostname}}", name]), "integration-cloud");
    const updated = JSON.parse(await exec("bun", "-e", 'console.log(JSON.stringify(await (await fetch("http://127.0.0.1:3001/status")).json()))'));
    assert.equal(updated.currentImage, installerAppId); assert.equal(updated.healthy, true);
    assert.equal((await api("/release/registry")).body.configured, true);
    assert.equal(await exec("stat", "-c", "%a", "/data/supervisor/docker-auth/config.json"), "600");
    const selected = JSON.parse(await exec("bun", "-e", 'console.log(await Bun.file("/data/app/update.json").text())'));
    assert.equal(selected.releaseSource.appRepository, "ghcr.io/example/fixture-app");
    assert.equal(selected.releaseSource.systemRepository, "ghcr.io/example/fixture-system");
    assert.equal(await run(["docker", "inspect", "--format", mappingTemplate, name]), mapping);
    await run(["bash", path, "--action", "rollback"]);
    assert.equal(await run(["docker", "inspect", "--format", "{{.Image}}", name]), originalSystem);
    const restored = JSON.parse(await exec("bun", "-e", 'console.log(JSON.stringify(await (await fetch("http://127.0.0.1:3001/status")).json()))'));
    assert.equal(restored.currentImage, originalApp); assert.equal(restored.healthy, true);
    console.log("PASS: real host installer pins and replaces System/app, preserves fork source/host publications/hostname, and restores the retained pair without registry pulls");
  }
  await run(["docker", "stop", "--time", "60", name]);
  assert.equal(await run(["docker", "inspect", "--format", mappingTemplate, name]), mapping, "persistent mappings survive stopped System");
  console.log("PASS: real System release operations and stopped-container publication persistence");
} catch (error) {
  const logs = Bun.spawnSync(["docker", "logs", "--tail", "100", name], { timeout: 5000 });
  console.error(logs.stdout.toString() + logs.stderr.toString());
  throw error;
} finally {
  await run(["docker", "rm", "-f", name]).catch(() => {});
  await run(["docker", "volume", "rm", volume]).catch(() => {});
  if (baselineApp) await run(["docker", "image", "rm", localBaseline]).catch(() => {});
  await rm(directory, { recursive: true, force: true });
}
