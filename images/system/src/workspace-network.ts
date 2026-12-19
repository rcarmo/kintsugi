import { resolvePrivateNetworkDestinations } from "./private-network.ts";
import type { PrivateNetworkDestination } from "../../../packages/shared/src/network-destinations.ts";
import { assignWorkspaceResolvers, createWorkspaceResolverControl, type WorkspacePolicies } from "./workspace-resolver.ts";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isJsonObject, isNotFoundError, writeJsonAtomic, createKeyedOperationQueue } from "../../../packages/core/src/index.ts";
import { command } from "./process.ts";
import { installWorkspaceFirewall, resolverAddresses, tailscaleResolvers } from "./firewall.ts";
import { addressInCidrs, canonicalNetworkCidr, parseNetworkConfiguration, parseNetworkPolicy, privateNetworkCidrs, offNetworkPolicy, type WorkspaceNetworkPolicy, type WorkspaceNetworkMode, type NetworkConfiguration } from "../../../packages/shared/src/network-policy.ts";

export function workspaceNetworkBridge(id: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id)) throw new Error("Invalid workspace ID");
  return `atw-${createHash("sha256").update(id).digest("hex").slice(0, 11)}`;
}

export async function systemNetworkDestinations(): Promise<string[]> {
  const links = JSON.parse(await command(["ip", "-j", "-d", "address", "show"]));
  return links.flatMap((link: { linkinfo?: { info_kind?: string }; addr_info: Array<{ family: string; local: string; prefixlen: number }> }) => link.addr_info
    .filter(address => address.family === "inet" || address.family === "inet6")
    .map(address => canonicalNetworkCidr(`${address.local}/${link.linkinfo?.info_kind === "bridge" ? address.prefixlen : address.family === "inet" ? 32 : 128}`)));
}

/** Privileged control is only on the app-owned Unix socket. Settings never
 * arrive from workspace traffic or a public supervisor endpoint. */
export async function createWorkspaceNetworkControl(buildClientsCgroup: string, path = "/data/supervisor/workspace-networks.json", backend: {
  destinations?: typeof systemNetworkDestinations;
  install?: typeof installWorkspaceFirewall;
  resolvers?: ReturnType<typeof createWorkspaceResolverControl>;
  resolve?: typeof resolvePrivateNetworkDestinations;
} = {}) {
  const serialize = createKeyedOperationQueue();
  const updateResolvers = backend.resolvers ?? createWorkspaceResolverControl();
  const controlAddresses = backend.destinations ?? systemNetworkDestinations;
  let policies: WorkspacePolicies = {};
  try {
    const saved: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!isJsonObject(saved)) throw new Error("Invalid saved workspace network policies");
    for (const [id, policy] of Object.entries(saved)) { workspaceNetworkBridge(id); policies[id] = parseNetworkPolicy(policy); }
  } catch (error) { if (!isNotFoundError(error)) throw error; }
  policies = assignWorkspaceResolvers(policies);
  const install = async (next: WorkspacePolicies) => {
    const denied = await controlAddresses();
    const networks = Object.entries(next).map(([id, policy]) => ({ bridge: workspaceNetworkBridge(id), policy: { ...policy, denied } }));
    await (backend.install ?? installWorkspaceFirewall)(buildClientsCgroup, [...resolverAddresses(await readFile("/etc/resolv.conf", "utf8")), ...tailscaleResolvers], networks);
    // Never bind DNS before its bridge/port ACL has been installed.
    await updateResolvers(next);
  };
  // Restore permissions before dockerd can auto-start existing containers.
  await install(policies);
  if (Object.keys(policies).length) await writeJsonAtomic(path, policies, { mode: 0o600 });
  return (request: { workspaceId: string; mode: WorkspaceNetworkMode; configuration: NetworkConfiguration; destinations?: PrivateNetworkDestination[] }): Promise<WorkspaceNetworkPolicy> => serialize("network", async () => {
    workspaceNetworkBridge(request.workspaceId);
    const config = parseNetworkConfiguration(request.configuration);
    if (request.mode !== "hosts" && request.destinations?.length) throw new Error("Exact destinations require listed-host mode");
    if (request.mode === "lan" && !config.cidrs.length) throw new Error("Configure local LAN CIDRs before enabling Local LAN access");
    const policy: WorkspaceNetworkPolicy = request.mode === "off" ? { ...offNetworkPolicy(), denied: await controlAddresses() } : {
      mode: request.mode, cidrs: request.mode === "hosts" ? [] : request.mode === "private" ? [...privateNetworkCidrs] : config.cidrs,
      dns: config.dns, search: config.search, denied: await controlAddresses(),
    };
    if (policy.dns.some(address => addressInCidrs(address, policy.denied))) throw new Error("DNS forwarder cannot be a Kintsugi control or workspace address");
    const next = assignWorkspaceResolvers({ ...policies, [request.workspaceId]: { ...policy, resolver: request.mode !== "off" ? policies[request.workspaceId]?.resolver : undefined } });
    try {
      await install(next);
      if (request.mode === "hosts") {
        const applied = next[request.workspaceId]!;
        const destinations = await (backend.resolve ?? resolvePrivateNetworkDestinations)(request.destinations ?? [], applied);
        next[request.workspaceId] = { ...applied, destinations: destinations.map(entry => ({ ...entry, addresses: [...entry.addresses] })) };
        await install(next);
      }
      await writeJsonAtomic(path, next, { mode: 0o600 });
    }
    catch (error) { await install(policies); throw error; }
    policies = next;
    return next[request.workspaceId]!;
  });
}
