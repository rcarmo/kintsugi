import { createWorkspaceDeviceReplacer } from "./workspace-device-replacement.ts";
import { completedReplacementState } from "./replacement-state.ts";
import { createWorkspaceUsbController, removedUsbPort } from "./workspace-usb.ts";
import { createInterface } from "node:readline";
import { requiredWorkspaceReplacementSystemVersion, assertWorkspaceReplacementStateCompatible, requiredResourceStateVersion, assertResourceStateCompatible } from "../../../packages/shared/src/resource-compatibility.ts";
import { requiredNetworkStateVersion, assertNetworkStateCompatible } from "../../../packages/shared/src/network-compatibility.ts";
import { systemVersionLabel } from "../../../packages/shared/src/system-version.ts";
import { systemVersion, requiredSystemVersionLabel, parseSystemVersion, assertSystemCompatible } from "../../../packages/shared/src/system-version.ts";
import { updaterSocket } from "../../../packages/shared/src/installation-update.ts";
import { tailscaleHttpsSettingsUrl, TailscaleHttpsDisabledError } from "../../../packages/shared/src/tailscale.ts";
import { prepareWorkspaceGpu } from "./workspace-gpu.ts";
import { hostSocketPath } from "../../../packages/host/src/protocol.ts";
import { startHostService } from "../../../packages/host/src/system/service.ts";
import { dirname } from "node:path";
import { escapeHtml } from "../../../packages/shared/src/html.ts";
import { accessModeSchema, validateProxyAccess, type ProxyAccess } from "../../../packages/shared/src/proxy-access.ts";
import { startLocalIngress, startProxyIngress, startAdminProxy } from "./local-ingress.ts";
import { installationStatus, type Activity } from "./installation-status.ts";
import { AppHealthMonitor, appHealthIntervalMs, healthPressureSample, probeAppHealth } from "./app-health.ts";
import { PullProgress } from "./pull-progress.ts";
import { readReleaseSettings, releaseReference } from "../../../packages/shared/src/release-source.ts";
import { createReleaseRegistry, releaseDockerConfig } from "./release-registry.ts";
import { createReleaseRequests, prepareRelease } from "./releases.ts";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { createWorkspaceDisks } from "./workspace-disks.ts";
import { defaultWorkspaceDiskGiB, workspaceDiskRoot } from "../../../packages/shared/src/workspace-disk.ts";
import { createWorkspaceNetworkControl } from "./workspace-network.ts";
import { readStorageDriver, storageContainerdConfig, assertStorageSupport } from "../../../packages/core/src/storage-driver.ts";
import { filesystemFailure } from "./filesystems.ts";
import { createWorkspaceResourceControl } from "./workspace-resources.ts";
import { initializeResources } from "./resources.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, chown, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { uninstallManagedResources, uninstallPlan, uninstallSocketPath, type UninstallState } from "./uninstall.ts";
import { parseArgs } from "node:util";
import { command, docker, sleep, stopCommands } from "./process.ts";
import { TailscaleHttps, TailscaleCertificateError } from "./tailscale-https.ts";
import { setSupervisorRoutes } from "./tailscale.ts";
import { supervisorFragment, page } from "./ui.ts";
import { readAppTheme } from "./app-theme.ts";

const { values } = parseArgs({
  options: {
    "access-mode": { type: "string", default: "tailscale" },
    "app-image": {
      type: "string",
      default: "ghcr.io/rcarmo/kintsugi:latest",
    },
  },
  strict: true,
});
let resources: Awaited<ReturnType<typeof initializeResources>>;
let workspaceResources: ReturnType<typeof createWorkspaceResourceControl> | undefined;
const storageDriver = await readStorageDriver("/data/supervisor/storage.json");
const timeout = 120_000;
const stateDir = "/data/supervisor";
await Promise.all(
  [
    stateDir,
    "/data/app",
    "/data/tailscale",
    ...(storageDriver === "erofs" ? ["/data/erofs-cache"] : []),
    "/run/tailscale",
  ].map((path) => mkdir(path, { recursive: true })),
);
await mkdir("/run/kintsugi-system", { recursive: true });
await writeFile("/run/kintsugi-system/access-v1", "");
// Retain the serialized accessMode field and external access API spelling.
type State = { accessMode?: "localhost" | "tailscale" | "proxy"; proxy?: ProxyAccess; localPort?: number; currentImage?: string; previousImage?: string; pendingImage?: string; tailscaleHostname?: string; runningContainers?: string[]; uninstall?: UninstallState };
const persisted: State = (await Bun.file(`${stateDir}/state.json`).exists())
  ? JSON.parse(await readFile(`${stateDir}/state.json`, "utf8"))
  : {};
persisted.accessMode ??= Value.Parse(accessModeSchema, values["access-mode"]);
persisted.tailscaleHostname = Value.Parse(Type.String({ pattern: "^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$" }), persisted.tailscaleHostname ?? "kintsugi-system");
if (persisted.proxy) persisted.proxy = validateProxyAccess(persisted.proxy);
if (persisted.accessMode === "proxy" && !persisted.proxy) throw new Error("Proxy mode requires installer --public-origin configuration");
const tailscaleHostname = persisted.tailscaleHostname;
if (persisted.pendingImage) Value.Assert(Type.String({ pattern: "^sha256:[a-f0-9]{64}$" }), persisted.pendingImage);
const tailscaleSelected = () => persisted.accessMode === "tailscale";
async function persist() {
  await writeFile(`${stateDir}/state.next`, JSON.stringify(persisted));
  await rename(`${stateDir}/state.next`, `${stateDir}/state.json`);
}
if (persisted.uninstall?.state === "running") {
  persisted.uninstall = { state: "failed", description: "Uninstall was interrupted. Run --uninstall again to finish removing the installation." };
  await persist();
}
let uninstalling = persisted.uninstall !== undefined;
let activity: Activity = { description: "Starting Kintsugi services" };
let failure: string | undefined;
let operation: "startup" | "update" = "startup";
let phase = 0;
let candidate = persisted.currentImage ?? values["app-image"]!;
let busy = false;
let activeOperation: Promise<void> = Promise.resolve();
let startup: Promise<void> = Promise.resolve();
let initialized = false;
let stopping = false;
const healthRecoveryMessage = "Kintsugi stopped responding to health checks";
const appHealth = new AppHealthMonitor({
  probe: probeAppHealth,
  stopped: () => stopping,
  routeToApp: open => configureRoutes(open ? 3000 : 3001),
  change(state, previous) {
    if (state === "recovering") stage("Kintsugi needs attention", 3);
    else if (state === "ready" && previous !== "degraded") stage("Kintsugi is ready", 4);
    else emit();
    if (state === "ready") emit("ready", "ready");
  },
  diagnostic(event) {
    const message = `App health: ${JSON.stringify(event)}`;
    if (!resources) { log(message); return; }
    const cgroup = dirname(dirname(resources.commandsCgroup));
    void healthPressureSample(cgroup, resources.swapControl?.systemLimit() ?? resources.systemSwapLimit).then(sample => log(`${message}; cgroup ${JSON.stringify(sample)}`), error => {
      log(`${message}; cgroup sample unavailable (${error instanceof Error ? error.name : "unknown error"})`);
    });
  },
});
let tailnetHost: string | undefined;
let connectionState = tailscaleSelected() ? "Starting" : "Stopped";
let authUrl: string | undefined;
let connectionAttempt: "idle" | "running" | "finished" = "idle";
let connectionFailure: string | undefined;
let networkError: string | undefined;
const tailscaleHttps = new TailscaleHttps();
let httpsAction: { description: string; url?: string } | undefined;
let lastNetworkSuccess = Date.now();
let connectionStateSince = Date.now();
let routeTarget = 3001;
let logProcess: ChildProcess | undefined;
const logs: string[] = [];
const subscribers = new Set<ReadableStreamDefaultController<Uint8Array>>();
const encoder = new TextEncoder();
function connectionProblem() {
  if (!tailscaleSelected()) return;
  if (httpsAction) return;
  if (connectionFailure) return connectionFailure;
  if (networkError && Date.now() - lastNetworkSuccess >= 60_000)
    return `Could not prepare the private connection: ${networkError}`;
  const awaitingUser = connectionState === "NeedsMachineAuth" ||
    (connectionState === "NeedsLogin" && !!authUrl);
  if (connectionState !== "Running" && !awaitingUser && Date.now() - connectionStateSince >= 120_000)
    return "The private connection did not finish starting within 2 minutes.";
}
function fragment() {
  const degradedHealth = appHealth.state === "degraded";
  return supervisorFragment({ operation, phase: degradedHealth ? 3 : phase, healthy: appHealth.state === "ready",
    recoveringHealth: appHealth.recovering, degradedHealth, stopping,
    failure: failure ?? (appHealth.state === "recovering" ? healthRecoveryMessage : undefined), candidate,
    connectionMode: persisted.accessMode!, connectionState, connectionProblem: connectionProblem(), connectionAction: tailscaleSelected() ? httpsAction : undefined, authUrl: tailscaleSelected() ? authUrl : undefined, logs });
}
function emit(event = "progress", data = fragment()) {
  for (const subscriber of subscribers)
    subscriber.enqueue(
      encoder.encode(
        `event: ${event}\ndata: ${data.replace(/\n/g, "\ndata: ")}\n\n`,
      ),
    );
}
function accessChanged() {
  emit("access", "changed");
  emit();
}
async function setConnectionMode(mode: "localhost" | "tailscale" | "proxy") {
  if (mode === "proxy" && !persisted.proxy) throw new Error("Configure proxy access through the installer first");
  persisted.accessMode = mode;
  if (mode === "tailscale" && connectionAttempt !== "running") {
    connectionAttempt = "idle";
    connectionFailure = networkError = undefined;
    connectionStateSince = lastNetworkSuccess = Date.now();
  }
  await persist();
  accessChanged();
}
setInterval(() => emit("ping", ""), 15000);
function log(text: string) {
  text = text.trimEnd();
  console.log(text);
  logs.push(...text.split("\n"));
  if (logs.length > 1000) logs.splice(0, logs.length - 1000);
  emit();
}
function reportFailure(message: string) {
  failure = message;
  stage("Kintsugi needs attention");
  log(failure);
}
function stage(text: string, nextPhase = phase) {
  phase = nextPhase;
  activity = { description: text };
  log(text);
}
const children: ChildProcess[] = [];
const intentionallyStopped = new WeakSet<ChildProcess>();
function daemon(args: string[]) {
  const child = spawn(args[0]!, args.slice(1), { stdio: "inherit" });
  children.push(child);
  child.on("error", (error) => {
    log(error.message);
    void shutdown(1);
  });
  child.on("exit", (code, signal) => {
    children.splice(children.indexOf(child), 1);
    if (!stopping && !intentionallyStopped.has(child)) {
      log(`${args[0]} exited (${code ?? signal})`);
      void shutdown(1);
    }
  });
  return child;
}
async function waitFor(
  check: () => Promise<boolean>,
  milliseconds: number,
  description: string,
) {
  const end = Date.now() + milliseconds;
  while (Date.now() < end && !stopping) {
    if (await check()) return;
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${description}`);
}
async function existsContainer() {
  return (await docker("ps", "-aq", "--filter", "name=^kintsugi$")).length > 0;
}
async function pullImage(reference: string, description: string) {
  const progress = new PullProgress();
  stage(description);
  try {
    await command(["docker", "--config", releaseDockerConfig, "pull", reference], (chunk) => {
      const layers = progress.push(chunk);
      activity = { description: layers ? `${description} · ${layers.completed}/${layers.total} layers ready` : description };
      log(chunk);
    }, 1_800_000);
  } finally {
    activity = { description };
  }
}
async function prepareImage(reference: string, options: { pullApp: boolean; pullDependencies: boolean }): Promise<string> {
  // Resolve the exact local image ID once. No subsequent tag lookup can change the update.
  if (options.pullApp && !(await docker("image", "ls", "-q", reference)))
    await pullImage(reference, "Downloading Kintsugi");
  const image = JSON.parse(await docker("image", "inspect", reference))[0];
  assertStorageSupport(image.Config.Labels, storageDriver);
  assertSystemCompatible(systemVersion, parseSystemVersion(image.Config.Labels?.[requiredSystemVersionLabel]));
  assertNetworkStateCompatible(await requiredNetworkStateVersion("/data"), image.Config.Labels, { [systemVersionLabel]: String(systemVersion) });
  assertResourceStateCompatible(await requiredResourceStateVersion("/data"), image.Config.Labels, { [systemVersionLabel]: String(systemVersion) });
  assertWorkspaceReplacementStateCompatible(await requiredWorkspaceReplacementSystemVersion("/data"), image.Config.Labels, { [systemVersionLabel]: String(systemVersion) });
  if (persisted.proxy && image.Config.Labels?.["kintsugi.deployment-config"] !== "1") throw new Error("App image does not support configured proxy access");
  const preload: unknown = JSON.parse(
    image.Config.Labels?.["eagerly-preload"] ?? "[]",
  );
  if (
    !Value.Check(Type.Array(Type.String({ minLength: 1, pattern: "^(?!-)" })), preload)
  )
    throw new Error("eagerly-preload must be a JSON array of image references");
  for (const ref of preload) {
    if (options.pullDependencies) await pullImage(ref, `Downloading workspace image ${ref}`);
    const dependency = JSON.parse(await docker("image", "inspect", ref))[0];
    assertStorageSupport(dependency.Config.Labels, storageDriver);
  }
  return image.Id;
}
const releaseRegistry = createReleaseRegistry();
async function prepareSelectedRelease(reference: string) {
  return prepareRelease(reference, {
    fetcher: await releaseRegistry.fetcher(),
    pull: reference => pullImage(reference, "Downloading release image"),
    tag: async (pinned, alias) => { await docker("tag", pinned, alias); },
    inspect: async reference => {
      const image = JSON.parse(await docker("image", "inspect", reference))[0];
      assertStorageSupport(image.Config.Labels, storageDriver);
      return image.Id;
    },
  });
}
const releaseRequests = createReleaseRequests({
  settingsPath: "/data/app/update.json", registry: releaseRegistry,
  busy: () => busy || stopping || uninstalling,
  prepare: async reference => {
    if (busy || stopping || uninstalling) throw new Error("An app operation is already running");
    busy = true;
    try { return await prepareSelectedRelease(reference); }
    finally { busy = false; }
  },
});
let routing: Promise<void> = Promise.resolve();
let appliedRoute = "";
function accessOrigin(): string | undefined {
  if (persisted.accessMode === "proxy") return persisted.proxy?.origin;
  if (!tailscaleSelected()) return persisted.localPort ? `http://kintsugi.localhost:${persisted.localPort}` : undefined;
  if (tailnetHost && appliedRoute === `${tailnetHost}:${routeTarget}`) return `https://${tailnetHost}`;
  return undefined;
}
function configureRoutes(target: number): Promise<void> {
  routeTarget = target;
  // Serialize Serve mutations, always using the most recent desired destination.
  const previous = routing;
  routing = (async () => {
    try {
      await previous;
    } catch {
      /* Previous caller reports failure; this is its retry. */
    }
    while (tailscaleSelected() && tailnetHost && !stopping) {
      const key = `${tailnetHost}:${routeTarget}`;
      if (appliedRoute === key) return;
      const target = routeTarget;
      await setSupervisorRoutes(tailnetHost, target);
      appliedRoute = key;
    }
  })();
  return routing;
}
type Replacement = { image: string; pull: boolean } | { channel: true };
let replacement: Replacement = { image: persisted.pendingImage ?? candidate, pull: !persisted.currentImage && !persisted.pendingImage };
async function replace(request: Replacement, admittedHandoff?: () => void) {
  if ((busy && !admittedHandoff) || stopping || uninstalling) {
    admittedHandoff?.();
    throw new Error(
      "An app operation is already running or System is stopping",
    );
  }
  busy = true;
  appHealth.reset();
  failure = undefined;
  replacement = request;
  phase = 0;
  let releaseHandoff = admittedHandoff;
  try {
    await configureRoutes(3001);
    stage("Preparing Kintsugi");
    const preparedRelease = "channel" in request || (request.pull && /^(ghcr\.io|docker\.io)\//.test(request.image));
    const reference = "channel" in request
      ? (await prepareSelectedRelease(releaseReference(await readReleaseSettings("/data/app/update.json"), "app"))).imageId
      : preparedRelease ? (await prepareSelectedRelease(request.image)).imageId : request.image;
    candidate = reference;
    const exact = await prepareImage(reference, {
      pullApp: !preparedRelease && !("channel" in request) && request.pull,
      pullDependencies: !preparedRelease && !("channel" in request) && request.pull,
    });
    candidate = exact;
    if (stopping) return;
    releaseHandoff ??= await workspaceResources?.beginContainerHandoff();
    // Recheck unresolved journals after the handoff closes new workspace work.
    await prepareImage(exact, { pullApp: false, pullDependencies: false });
    if (stopping) return;
    stage("Stopping Kintsugi", 1);
    if (stopping) return;
    logProcess?.kill();
    logProcess = undefined;
    if (await existsContainer()) {
      if (stopping) return;
      await docker("stop", "--time", "30", "kintsugi");
      if (stopping) return;
      await docker("rm", "kintsugi");
    }
    if (stopping) return;
    stage("Starting Kintsugi", 2);
    await docker(
      "run",
      "-d",
      "--init",
      "--name",
      "kintsugi",
      "--network",
      "host",
      "--cgroup-parent",
      resources.managementCgroupParent,
      "--cgroupns",
      "host",
      "--mount",
      `type=bind,src=${resources.commandsCgroup},dst=/run/kintsugi-system/workload-processes`,
      "--mount",
      `type=bind,src=${resources.buildClientsCgroup},dst=/run/kintsugi-system/build-client-processes`,
      "--mount",
      "type=bind,src=/run/kintsugi-system/resources.json,dst=/run/kintsugi-system/resources.json,readonly",
      "--mount",
      "type=bind,src=/run/kintsugi-host,dst=/run/kintsugi-host,readonly",
      "--mount",
      "type=bind,src=/run/kintsugi-system/access-v1,dst=/run/kintsugi-system/access-v1,readonly",
      "--label",
      "kintsugi.role=app",
      "--mount",
      "type=bind,src=/data/app,dst=/data/app",
      "--mount",
      `type=bind,src=${workspaceDiskRoot},dst=${workspaceDiskRoot},bind-propagation=rslave`,
      "--mount",
      "type=bind,src=/run/kintsugi-system/storage.json,dst=/etc/kintsugi/storage.json,readonly",
      ...(storageDriver === "erofs" ? ["--mount", "type=bind,src=/data/erofs-cache,dst=/data/erofs-cache"] : []),
      "--mount",
      "type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock",
      "--mount",
      "type=bind,src=/run/containerd/containerd.sock,dst=/run/containerd/containerd.sock",
      "--mount",
      "type=bind,src=/var/run/tailscale,dst=/var/run/tailscale",
      exact,
    );
    logProcess = spawn(
      "docker",
      ["logs", "--follow", "--since", "1m", "kintsugi"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    for (const output of [logProcess.stdout!, logProcess.stderr!])
      output.on("data", (data) => log(data.toString().trimEnd()));
    stage("Checking Kintsugi is healthy", 3);
    await waitFor(async () => (await probeAppHealth()).kind === "ok", timeout, "Kintsugi health");
    if (stopping) return;
    const completed = completedReplacementState(persisted, exact, stopping);
    if (!completed) return;
    if (completed.removePendingImage) delete persisted.pendingImage;
    Object.assign(persisted, completed.value);
    await persist();
    stage("Opening Kintsugi", 4);
    await openApp();
  } catch (error) {
    reportFailure(error instanceof Error ? error.message : String(error));
  } finally {
    releaseHandoff?.();
    busy = false;
    emit();
  }
}
async function openApp() {
  await configureRoutes(3000);
  if (stopping) return;
  failure = undefined;
  appHealth.ready();
}

// Reserve the operation while probing/routing so replacement and shutdown cannot
// race a late successful probe into reopening the old app.
async function recheckHealth(supervisorTimerLateMs?: number) {
  busy = true;
  try {
    await appHealth.recheck(supervisorTimerLateMs);
  } catch (error) {
    log(String(error));
  } finally {
    busy = false;
  }
}
function allowedOrigin(request: Request) {
  const origin = request.headers.get("origin");
  return (
    !origin ||
    (persisted.localPort && origin === `http://kintsugi.localhost:${persisted.localPort}`) ||
    origin === new URL(request.url).origin ||
    (tailnetHost &&
      (origin === `https://${tailnetHost}` ||
        origin === `https://${tailnetHost}:8443`))
  );
}
const localIngress = startLocalIngress(() => routeTarget);
const proxyIngress = startProxyIngress(() => routeTarget === 3000 ? 3000 : 0, () => persisted.accessMode === "proxy" ? persisted.proxy : undefined);
const adminProxy = startAdminProxy(() => persisted.proxy);
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 3001,
  idleTimeout: 0,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/release/updater/")) {
      const operation = url.pathname.slice("/release/updater/".length);
      if (operation === "capabilities" && request.method === "GET") return Response.json({ installed: existsSync("/run/kintsugi-updater"), available: existsSync(updaterSocket) });
      if (!["status", "check", "prepare", "apply", "rollback"].includes(operation)) return new Response("Not found", { status: 404 });
      if ((operation === "status" ? "GET" : "POST") !== request.method) return new Response("Method not allowed", { status: 405 });
      if (request.method === "POST" && !allowedOrigin(request)) return new Response("Forbidden", { status: 403 });
      if (!existsSync(updaterSocket)) return Response.json({ error: "Host updater is unavailable" }, { status: 503 });
      try { return await fetch(`http://updater/${operation}`, { unix: updaterSocket, method: request.method, headers: { "content-type": "application/json" }, body: request.method === "POST" ? await request.text() : undefined, signal: AbortSignal.timeout(120_000) }); }
      catch { return Response.json({ error: "Host updater is unavailable" }, { status: 503 }); }
    }
    if (url.pathname.startsWith("/release/")) {
      if (request.method !== "GET" && !allowedOrigin(request)) return new Response("Forbidden", { status: 403 });
      const response = await releaseRequests(request);
      if (response) return response;
    }
    if (url.pathname === "/access") {
      if (request.method === "POST") {
        if (!allowedOrigin(request)) return new Response("Forbidden", { status: 403 });
        const body: unknown = await request.json().catch(() => null);
        if (!Value.Check(Type.Object({ mode: Type.Optional(accessModeSchema), localPort: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })) }), body)) return new Response("Invalid access setting", { status: 400 });
        if (body.mode === "proxy" && !persisted.proxy) return new Response("Proxy access is not configured", { status: 400 });
        if (body.localPort) persisted.localPort = body.localPort;
        if (body.mode) await setConnectionMode(body.mode);
        else { await persist(); accessChanged(); }
      }
      return Response.json({ mode: persisted.accessMode, proxy: persisted.proxy, localPort: persisted.localPort, connectionState, authUrl, origin: accessOrigin(), error: connectionFailure ?? networkError });
    }
    if (url.pathname === "/status") {
      // Handoff requires a fresh successful probe. Status requests never advance the ingress failure count.
      const probe = appHealth.state === "ready" && !busy && !stopping ? await probeAppHealth() : undefined;
      const healthState = appHealth.state;
      const appResponding = healthState === "ready" && routeTarget === 3000 && probe?.kind === "ok";
      const degradedHealth = healthState === "degraded" || (healthState === "ready" && probe !== undefined && probe.kind !== "ok");
      return Response.json({
        ...installationStatus({
          activity,
          failure: failure ?? connectionProblem(),
          recoveringHealth: appHealth.recovering || degradedHealth, degradedHealth,
          stopping, busy, appResponding, hostname: tailnetHost, appliedRoute,
          connectionState, authUrl, connectionAction: httpsAction, logs,
          localOrigin: accessOrigin(),
          proxyMode: persisted.accessMode === "proxy",
          localMode: !tailscaleSelected(),
        }),
        failure: failure ?? (healthState === "recovering" ? healthRecoveryMessage : undefined),
        healthy: appResponding && !busy && !stopping,
        appHealth: degradedHealth ? "degraded" : healthState,
        busy,
        candidate,
        systemVersion,
        workspaceResources: workspaceResources?.status(),
        currentImage: persisted.currentImage,
        previousImage: persisted.previousImage,
        uninstall: persisted.uninstall,
        tailnetHost,
        connectionState,
        localOrigin: persisted.localPort ? `http://kintsugi.localhost:${persisted.localPort}` : undefined,
        logs,
      });
    }
    if (url.pathname === "/events") {
      const origin = request.headers.get("origin");
      if (origin && !allowedOrigin(request))
        return new Response("Forbidden", { status: 403 });
      let controller: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
          subscribers.add(c);
          c.enqueue(
            encoder.encode(
              `event: progress\ndata: ${fragment().replace(/\n/g, "\ndata: ")}\n\n`,
            ),
          );
          if (appHealth.state === "ready" && !busy && !stopping)
            c.enqueue(encoder.encode("event: ready\ndata: ready\n\n"));
        },
        cancel() {
          subscribers.delete(controller);
        },
      });
      const headers = new Headers({
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      if (origin) {
        headers.set("access-control-allow-origin", origin);
        headers.set("vary", "Origin");
      }
      return new Response(stream, { headers });
    }
    if (request.method === "POST") {
      if (uninstalling) return new Response("Installation is being uninstalled", { status: 409 });
      if (!allowedOrigin(request))
        return new Response("Forbidden", { status: 403 });
      if (url.pathname === "/local") {
        await setConnectionMode("localhost");
        return Response.redirect(url.origin, 303);
      }
      if (url.pathname === "/connect") {
        if (stopping) return new Response("System is stopping", { status: 503 });
        await setConnectionMode("tailscale");
        return request.headers.get("accept")?.includes("text/html") ? Response.redirect(url.origin, 303) : new Response(null, { status: 202 });
      }
      if (!initialized || stopping)
        return new Response("System is starting or stopping", { status: 503 });
      if (busy)
        return new Response("An operation is already running", { status: 409 });
      if (url.pathname === "/recheck") {
        if (!appHealth.recovering) return new Response("No health recovery is pending", { status: 409 });
        activeOperation = recheckHealth();
        await activeOperation;
        return Response.redirect(request.headers.get("origin") ?? url.origin, 303);
      }
      if (url.pathname === "/restart") {
        if (!persisted.currentImage) return new Response("No app image to restart", { status: 409 });
        activeOperation = replace({ image: persisted.currentImage, pull: false });
        return new Response(null, { status: 202 });
      }
      if (url.pathname === "/retry") {
        activeOperation = replace(replacement);
        return Response.redirect(
          request.headers.get("origin") ?? url.origin,
          303,
        );
      }
      if (url.pathname === "/rollback") {
        if (!persisted.previousImage) return Response.json({ error: "No previous app image is recorded" }, { status: 409 });
        operation = "update";
        activeOperation = replace({ image: persisted.previousImage, pull: false });
        return Response.json({ accepted: true }, { status: 202 });
      }
      if (url.pathname === "/update-channel") {
        operation = "update";
        // replace reserves busy and clears stale health/failure synchronously,
        // before acknowledging. No app request or healthy startup is required.
        activeOperation = replace({ channel: true });
        return Response.json({ accepted: true }, { status: 202 });
      }
      if (url.pathname === "/update") {
        const body: unknown = await request.json().catch(() => null);
        if (
          !Value.Check(Type.Object({ image: Type.String({ minLength: 1, pattern: "^(?!-)[^\\s]+$" }) }), body)
        )
          return new Response("Expected image reference", { status: 400 });
        // Reserve the operation across asynchronous validation; reject invalid requests
        // before interrupting the healthy app.
        if (busy || stopping)
          return new Response(
            "An operation is already running or System is stopping",
            { status: 409 },
          );
        busy = true;
        let exact: string;
        let handoff: (() => void) | undefined;
        try {
          exact = await prepareImage(body.image, { pullApp: false, pullDependencies: false });
          if (stopping) throw new Error("System is stopping");
          handoff = await workspaceResources?.beginContainerHandoff();
          // Recheck the exact target only after the handoff blocks new workspace transitions.
          await prepareImage(exact, { pullApp: false, pullDependencies: false });
        } catch (error) {
          handoff?.();
          busy = false;
          return new Response(String(error), { status: stopping ? 503 : 400 });
        }
        const previousTarget = routeTarget;
        try {
          await configureRoutes(3001);
        } catch (error) {
          await configureRoutes(previousTarget).catch(routeError => log(String(routeError)));
          handoff?.();
          busy = false;
          return new Response(String(error), { status: 502 });
        }
        operation = "update";
        stage("Preparing Kintsugi", 0);
        // Route first, acknowledge, then give the app time to relay that acknowledgement.
        // Replacement remains supervisor-owned if the requesting browser disconnects.
        activeOperation = (async () => {
          await Bun.sleep(1000);
          if (!stopping) await replace({ image: exact, pull: false }, handoff);
          else { handoff?.(); busy = false; }
        })();
        return Response.json({ accepted: true }, { status: 202 });
      }
    }
    if (url.pathname === "/client.js" || url.pathname === "/design-system.css")
      return new Response(
        Bun.file(new URL(`.${url.pathname}`, import.meta.url)),
        { headers: { "access-control-allow-origin": "*" } },
      );
    // Tailscale preserves the app path when routing this origin to the supervisor.
    // Open workspace tabs must reach progress rather than a missing app route.
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response("Not found", { status: 404 });
    if (url.pathname !== "/")
      return new Response(null, { status: 303, headers: { location: "/", "cache-control": "no-store" } });
    const diagnostic = url.port === "8443" || url.hostname === "system.kintsugi.localhost";
    const local = url.hostname.endsWith(".localhost");
    const events = local ? `${url.protocol}//system.kintsugi.localhost:${url.port}/events` : tailnetHost
      ? `https://${tailnetHost}:8443/events`
      : "/events";
    return new Response(
      page(
        "Kintsugi System",
        `<section data-controller="progress" data-progress-events-value="${escapeHtml(events)}" data-progress-return-value="${!diagnostic && (local || !!tailnetHost)}"><div data-progress-content>${fragment()}</div></section>`,
        local ? "" : tailnetHost ? `https://${tailnetHost}:8443` : "",
        await readAppTheme(),
      ),
      { headers: { "content-type": "text/html" } },
    );
  },
});
// Only root inside System (the host installer via docker exec) can request deletion.
// Never expose this operation through the public local/Tailscale supervisor routes.
await rm(uninstallSocketPath, { force: true });
const previousUmask = process.umask(0o077);
const uninstallControl = Bun.serve({
  unix: uninstallSocketPath,
  async fetch(request) {
    if (new URL(request.url).pathname !== "/uninstall") return new Response("Not found", { status: 404 });
    if (!initialized || stopping || busy) return new Response("System is starting or busy", { status: 503 });
    if (request.method === "GET") {
      try { return Response.json(await uninstallPlan(docker)); }
      catch (error) { log(String(error)); return new Response("Could not read workspace inventory. Nothing has been deleted.", { status: 500 }); }
    }
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const body: unknown = await request.json().catch(() => null);
    if (!Value.Check(Type.Object({ token: Type.String({ pattern: "^[a-f0-9]{64}$" }) }, { additionalProperties: false }), body))
      return new Response("Expected the reviewed uninstall inventory token", { status: 400 });
    if (persisted.uninstall?.state === "complete") return new Response(null, { status: 202 });
    // Reserve before yielding, so health recovery and updates cannot restart the app.
    uninstalling = true;
    busy = true;
    appHealth.reset();
    activeOperation = (async () => {
      const progress = async (description: string) => {
        persisted.uninstall = { state: "running", description };
        await persist();
        stage(description);
      };
      try {
        await progress("Preparing to uninstall Kintsugi");
        await configureRoutes(3001);
        logProcess?.kill();
        logProcess = undefined;
        await uninstallManagedResources({ token: body.token, docker, progress });
        persisted.runningContainers = [];
        persisted.uninstall = { state: "complete", description: "Managed resources deleted. Ready to remove System and its installation volume." };
        await persist();
        stage(persisted.uninstall.description);
      } catch (error) {
        const description = error instanceof Error ? error.message : String(error);
        persisted.uninstall = { state: "failed", description };
        await persist();
        log(description);
      } finally {
        busy = false;
      }
    })();
    return new Response(null, { status: 202 });
  },
});
await chmod(uninstallSocketPath, 0o600);
process.umask(previousUmask);

async function shutdown(code: number) {
  if (stopping) return;
  stopping = true;
  appHealth.reset();
  stage("Stopping Kintsugi services");
  // Stop sampling before shutdown stops containers; a service stop is not an operator park or OOM.
  await workspaceResources?.shutdown();
  stopCommands();
  await startup;
  await activeOperation;
  await routing.catch((error) => log(String(error)));
  try {
    if (!uninstalling) {
      const running = (await docker("ps", "-q", "--filter", "name=^kintsugi$"))
        .split("\n")
        .filter(Boolean);
      const all = (await docker("ps", "-q")).split("\n").filter(Boolean);
      persisted.runningContainers = [
        ...new Set([
          ...(persisted.runningContainers ?? []),
          ...all.filter((id) => !running.includes(id)),
        ]),
      ];
      await persist();
      if (all.length) await docker("stop", "--time", "20", ...all);
    }
  } catch (error) {
    log(String(error));
    code = 1;
  }
  logProcess?.kill();
  for (const child of [...children].reverse()) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    child.kill("SIGTERM");
    await Promise.race([
      new Promise((resolve) => child.once("exit", resolve)),
      sleep(15000),
    ]);
  }
  localIngress.stop(true);
  proxyIngress.stop(true);
  adminProxy.stop(true);
  uninstallControl.stop(true);
  server.stop(true);
  process.exit(code);
}
process.on("SIGTERM", () => {
  void shutdown(0);
});
process.on("SIGINT", () => {
  void shutdown(0);
});
async function initialize() {
  stage("Checking Docker host requirements");
  failure = filesystemFailure(await readFile("/proc/filesystems", "utf8"), storageDriver);
  if (failure) {
    log(failure);
    return;
  }
  resources = await initializeResources();
  const network = await createWorkspaceNetworkControl(resources.buildClientsCgroupParent);
  const usb = createWorkspaceUsbController(log);
  const deviceReplacer = createWorkspaceDeviceReplacer({ log });
  workspaceResources = createWorkspaceResourceControl({ replaceDevices: deviceReplacer.replace, admitDocker: deviceReplacer.admitDocker, continueDocker: deviceReplacer.continueDocker, enableDocker: deviceReplacer.enableDocker, disableDocker: deviceReplacer.disableDocker, deviceReplacementPending: deviceReplacer.pending, pendingDeviceReplacements: deviceReplacer.pendingIds, recoverDeviceReplacement: deviceReplacer.recover, usbGrantCurrent: usb.current, prepareUsbGrant: usb.admit, releaseUsbGrant: usb.release, pruneUsbGrants: usb.prune, pids: resources.policy.pids, memory: resources.policy.memory, cpus: resources.effectiveCpus, swap: resources.swapBudget, swapControl: resources.swapControl, swapSupported: resources.swapSupported, systemMemory: resources.effectiveMemory, cgroupParent: resources.workloadsCgroupParent, meterDocker: (signal, ...args) => command(["docker", ...args], undefined, 10_000, signal), docker: (...args) => command(["docker", ...args], undefined, 10_000) });
  // Prepare private mounts before Docker restores containers or the app sees their bind paths.
  if (!existsSync("/dev/loop-control")) await command(["mknod", "-m", "0660", "/dev/loop-control", "c", "10", "237"]);
  const disks = createWorkspaceDisks({ command: args => command(args, undefined, 60_000),
    containerExists: async id => Boolean((await docker("ps", "-aq", "--filter", `name=^/kintsugi-${id.replaceAll(".", "\\.")}$`)).trim()),
    defaultDiskGiB: async () => (await workspaceResources!.policy()).defaultDiskGiB ?? defaultWorkspaceDiskGiB,
  });
  await disks.initialize((id, error) => log(`Could not restore disk for workspace ${id}: ${String(error)}`));
  await startHostService({ diskControl: request => request.action === "grow" ? disks.grow(request.workspaceId, request.limitGiB) : disks[request.action](request.workspaceId), workspaceCounters: (ids, signal) => workspaceResources!.counters(ids, signal), resourceControl: request => {
    if (request.operation === "resource-policy") {
      if (request.action === "configure") return workspaceResources!.configurePolicy(request.changes);
      if (request.action === "configure-swap") return workspaceResources!.configureSharedSwap(request.changes);
      return workspaceResources!.policy();
    }
    if (request.action === "inspect") return workspaceResources!.inspect(request.workspaceId, request.namespace);
    if (request.action === "configure") return workspaceResources!.configure(request.workspaceId, request.changes);
    if (request.action === "park") return workspaceResources!.park(request.workspaceId);
    if (request.action === "recover") return workspaceResources!.recoverPending(request.workspaceId);
    if (request.action === "devices") return workspaceResources!.changeDevices(request.workspaceId, request.change);
    if (request.action === "docker") return workspaceResources!.beginDockerChange(request.workspaceId, request.namespace, request.change);
    return workspaceResources!.admit(request.workspaceId, request.recover ?? false);
  }, root: dirname(dirname(resources.commandsCgroup)), effectiveMemory: resources.effectiveMemory, network });
  await chown(hostSocketPath, 1000, 1000);
  try { await usb.refresh(); } catch (error) { log(`Could not initialise workspace USB profiles: ${String(error)}`); }
  try {
    const count = await prepareWorkspaceGpu(log);
    if (count) log(`Workspace GPU profiles available: ${count}`);
  } catch (error) {
    log(`Workspace GPU unavailable: ${String(error)}`);
  }
  await writeFile("/run/kintsugi-system/storage.json", JSON.stringify({ driver: storageDriver }));
  await writeFile("/run/kintsugi-system/containerd.toml", storageContainerdConfig(await readFile("/etc/containerd/config.toml", "utf8"), storageDriver));
  daemon(["containerd", "--config", "/run/kintsugi-system/containerd.toml"]);
  await waitFor(
    async () => {
      try {
        await command(["ctr", "version"]);
        return true;
      } catch {
        return false;
      }
    },
    30000,
    "containerd",
  );
  daemon(["dockerd", "--config-file", "/run/kintsugi-system/daemon.json"]);
  await waitFor(
    async () => {
      try {
        await docker("info");
        return true;
      } catch {
        return false;
      }
    },
    60000,
    "Docker",
  );
  if (uninstalling) { initialized = true; return; }
  await deviceReplacer.recoverAll();
  const recovery = await workspaceResources.reconcile(true, persisted.runningContainers ?? []);
  let checking: Promise<void> | undefined;
  let checkAgain = false;
  function reconcileWorkspaceDevices(): Promise<void> {
    checkAgain = true;
    checking ??= (async () => {
      while (checkAgain && !stopping) {
        checkAgain = false;
        try { await usb.refresh(); } catch (error) { log(`Could not refresh workspace USB devices: ${String(error)}`); }
        try { await workspaceResources!.reconcile(); } catch (error) { log(`Workspace resource control failed: ${String(error)}`); }
      }
    })().finally(() => { checking = undefined; });
    return checking;
  }
  const monitor = spawn("udevadm", ["monitor", "--kernel", "--subsystem-match=usb"], { stdio: ["ignore", "pipe", "ignore"] });
  children.push(monitor);
  createInterface({ input: monitor.stdout }).on("line", line => {
    const port = removedUsbPort(line);
    if (port) { usb.removed(port); void reconcileWorkspaceDevices(); }
  });
  monitor.on("error", error => log(`USB event monitor unavailable; polling remains active: ${error.message}`));
  monitor.on("close", () => { const index = children.indexOf(monitor); if (index >= 0) children.splice(index, 1); });
  void (async () => {
    while (!stopping) {
      await sleep(2000);
      if (!stopping) await reconcileWorkspaceDevices();
    }
  })();
  for (const id of new Set([...(persisted.runningContainers ?? []), ...recovery.restore])) {
    if (stopping) break;
    try {
      const [container] = JSON.parse(await docker("inspect", id));
      if (container.Config.Labels?.["com.kintsugi.type"] === "workspace") await workspaceResources.admit(container.Config.Labels["com.kintsugi.workspace-id"]);
      await docker("start", id);
    } catch (error) {
      // A removed, failed or unadmitted workload must not prevent management from booting.
      log(`Container restore held: ${String(error)}`);
    }
  }
  persisted.runningContainers = [];
  await persist();
  // Tailscale login may happen after app boot. Its network state is independent.
  void (async () => {
    connectionStateSince = lastNetworkSuccess = Date.now();
    let lastAccess = "";
    let tailscaleProcess: ChildProcess | undefined;
    let login: AbortController | undefined;
    function notifyAccessChanges() {
      const nextAccess = JSON.stringify([persisted.accessMode, connectionState, authUrl, connectionFailure, networkError, httpsAction, accessOrigin()]);
      if (nextAccess !== lastAccess) { lastAccess = nextAccess; accessChanged(); }
    }
    while (!stopping) {
      if (!tailscaleSelected()) {
        if (tailscaleProcess) {
          login?.abort();
          login = undefined;
          intentionallyStopped.add(tailscaleProcess);
          const child = tailscaleProcess;
          const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
          tailscaleProcess.kill("SIGTERM");
          await exited;
          tailscaleProcess = undefined;
        }
        connectionState = "Stopped";
        authUrl = tailnetHost = connectionFailure = networkError = undefined;
        httpsAction = undefined;
        appliedRoute = "";
        connectionAttempt = "idle";
        tailscaleHttps.reset();
        notifyAccessChanges();
        await sleep(3000);
        continue;
      }
      if (!tailscaleProcess) {
        tailscaleProcess = daemon([
          "tailscaled",
          "--state=/data/tailscale/tailscaled.state",
          "--socket=/var/run/tailscale/tailscaled.sock",
        ]);
        connectionStateSince = lastNetworkSuccess = Date.now();
      }
      try {
        const status = JSON.parse(
          await command(["tailscale", "status", "--json"], undefined, 5000),
        );
        if (!tailscaleSelected()) continue;
        if (status.BackendState !== connectionState) connectionStateSince = Date.now();
        connectionState = status.BackendState;
        authUrl = status.AuthURL || undefined;
        if (connectionAttempt === "idle" &&
            (connectionState === "NeedsLogin" || connectionState === "Stopped")) {
          connectionAttempt = "running";
          // The browser sign-in is the user's consent; generating its URL does
          // not connect an account. System owns this command and its deadline.
          const attempt = new AbortController();
          login = attempt;
          void command(["tailscale", "up", "--timeout=10m", "--hostname", tailscaleHostname], log, 610_000, attempt.signal)
            .catch((error) => {
              if (!tailscaleSelected() || attempt.signal.aborted) return;
              connectionFailure = `Could not connect Kintsugi: ${String(error)}`;
              log(connectionFailure);
            }).finally(() => { if (tailscaleSelected() && !attempt.signal.aborted) connectionAttempt = "finished"; });
        }
        if (connectionState === "Running" && status.Self?.HostName !== persisted.tailscaleHostname) await command(["tailscale", "set", "--hostname", persisted.tailscaleHostname!], undefined, 5000);
        const host =
          status.BackendState === "Running"
            ? status.Self.DNSName.replace(/\.$/, "")
            : undefined;
        if (host) {
          const changed = host !== tailnetHost;
          if (changed) {
            tailnetHost = undefined;
            appliedRoute = "";
            httpsAction = { description: "Preparing Tailscale HTTPS…" };
            accessChanged();
          }
          await tailscaleHttps.prepare(host, Value.Parse(Type.Optional(Type.Union([Type.Null(), Type.Array(Type.String())])), status.CertDomains));
          if (!tailscaleSelected()) continue;
          tailnetHost = host;
          await configureRoutes(routeTarget);
          if (changed) log(`Tailscale ready: https://${host}`);
        } else {
          tailnetHost = undefined;
          appliedRoute = "";
          tailscaleHttps.reset();
        }
        lastNetworkSuccess = Date.now();
        networkError = undefined;
        httpsAction = undefined;
        if (host) connectionFailure = undefined;
      } catch (error) {
        if (!tailscaleSelected()) continue;
        networkError = error instanceof Error ? error.message : String(error);
        if (error instanceof TailscaleHttpsDisabledError || error instanceof TailscaleCertificateError) {
          tailnetHost = undefined;
          appliedRoute = "";
          httpsAction = { description: networkError, url: tailscaleHttpsSettingsUrl };
        } else {
          httpsAction = undefined;
        }
        log(`Tailscale: ${networkError}`);
      }
      notifyAccessChanges();
      await sleep(3000);
    }
  })();
  if (stopping) return;
  if (persisted.accessMode === "localhost") await waitFor(async () => !!persisted.localPort, 60000, "installer to register the local port");
  initialized = true;
  activeOperation = replace(replacement);
  void (async () => {
    while (!stopping) {
      const scheduledAt = performance.now() + appHealthIntervalMs;
      await sleep(appHealthIntervalMs);
      if (appHealth.state === "inactive" || busy || stopping || uninstalling) continue;
      activeOperation = recheckHealth(Math.max(0, Math.round(performance.now() - scheduledAt)));
      await activeOperation;
    }
  })();
}
startup = initialize().catch((error) => {
  if (!stopping) {
    reportFailure(error instanceof Error ? error.message : String(error));
  }
});
