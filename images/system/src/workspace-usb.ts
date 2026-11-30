import { workspaceDeviceAuthorizationLabel } from "../../../packages/shared/src/workspace-devices.ts";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { readTextIfExists, writeJsonAtomic } from "../../../packages/core/src/fs.ts";
import { currentWorkspaceUsbProfile, hasWorkspaceUsbGrant, isUsbPort, parseWorkspaceUsbConfig, readUsbConnection, usbCdiName, workspaceUsbLabel, workspaceUsbCatalogue, workspaceUsbCdiDirectory, workspaceUsbCdiKind, workspaceUsbConfig, type WorkspaceUsbApproval, type WorkspaceUsbProfile } from "../../../packages/shared/src/workspace-usb.ts";

export async function resolveUsbProfiles(approvals: WorkspaceUsbApproval[], read = readUsbConnection): Promise<WorkspaceUsbProfile[]> {
  const profiles: WorkspaceUsbProfile[] = [];
  for (const { id, label, port, vendorId, productId, serial, access = "read-only" } of approvals) {
    const device = await read(port);
    if (!device || device.vendorId !== vendorId || device.productId !== productId || (serial !== undefined && serial !== device.serial)) continue;
    profiles.push({ id, label, port, access, address: device.address, minor: device.minor, fingerprint: device.fingerprint });
  }
  return profiles;
}

export const usbDetachedPath = "/run/kintsugi-usb-detached.json";
export const usbAttachedPath = "/run/kintsugi-usb-attached.json";
export function usbCdiSpec(workspaceId: string, profile: WorkspaceUsbProfile | undefined, marker: string) {
  // Supply the kernel numbers explicitly. Docker's private /dev is only a snapshot and
  // may not contain nodes for a USB peripheral connected after System started.
  const mounts = [{ hostPath: marker, containerPath: profile ? usbAttachedPath : usbDetachedPath, options: ["bind", "ro", "nosuid", "nodev", "noexec"] }];
  const containerEdits = profile ? { mounts, deviceNodes: [{
    path: profile.address, type: "c", major: 189, minor: profile.minor,
    permissions: profile.access === "read-only" ? "r" : "rw",
    fileMode: profile.access === "read-only" ? 0o444 : 0o666,
  }] } : { mounts };
  return { cdiVersion: "0.6.0", kind: workspaceUsbCdiKind, devices: [{ name: usbCdiName(workspaceId), containerEdits }] };
}

export type UsbAdmission = { workspaceId: string; labels: Record<string, string>; recover: boolean; detached: boolean; peers: string[] };
const usbPaths = { config: workspaceUsbConfig, catalogue: workspaceUsbCatalogue, cdi: workspaceUsbCdiDirectory, detached: "/data/supervisor/usb/detached" };

export function createWorkspaceUsbController(log: (message: string) => void, paths = usbPaths, read = readUsbConnection) {
  let profiles: WorkspaceUsbProfile[] = [];
  let approvals: WorkspaceUsbApproval[] = [];
  let published: string | undefined;
  let lastError: string | undefined;
  const leases = new Map<string, { profile?: WorkspaceUsbProfile; authorization?: string; readFailed?: boolean; withdrawn?: boolean }>();
  const removed = new Set<string>();
  const specPath = (id: string) => join(paths.cdi, `${usbCdiName(id)}.json`);
  const detachedPath = (id: string, authorization?: string) => join(paths.detached, `${usbCdiName(authorization === undefined ? id : `${id}\0${authorization}`)}.json`);
  const previouslyDetached = async (id: string, authorization?: string) => await readTextIfExists(detachedPath(id, authorization)) !== undefined;
  const detachedMarker = join(paths.cdi, "..", "usb-detached.json");
  const witnessDirectory = (id: string) => join(paths.cdi, "..", "usb-attachments", usbCdiName(id));
  const isRemoved = (profile: WorkspaceUsbProfile) => removed.has(profile.fingerprint);
  async function release(id: string, stillRunning = false) {
    const lease = leases.get(id);
    if (!lease) return;
    lease.withdrawn = true;
    // A live spec includes this mount. A stale spec cached by Docker cannot start
    // after its unique mount source has been removed, even if CDI reload is delayed.
    await rm(witnessDirectory(id), { force: true, recursive: true });
    await rm(specPath(id), { force: true });
    if (!stillRunning) leases.delete(id);
  }
  async function matching(labels: Record<string, string>) {
    return currentWorkspaceUsbProfile(labels, profiles.filter(profile => !isRemoved(profile)), async port => {
      const approval = approvals.find(p => p.port === port && p.id === labels[workspaceUsbLabel]);
      const old = profiles.find(p => p.port === port);
      if (!approval || !old || (approval.access ?? "read-only") !== old.access) return;
      const device = await read(port);
      if (!device || device.vendorId !== approval.vendorId || device.productId !== approval.productId || (approval.serial !== undefined && approval.serial !== device.serial)) return;
      return device;
    });
  }
  return {
    release,
    async prune(ids: string[]) {
      const known = new Set(ids);
      for (const [id, lease] of leases) if (!known.has(id)) {
        try { await release(id); await rm(detachedPath(id, lease.authorization), { force: true }); }
        catch (error) { log(`Could not remove USB state for ${id}: ${String(error)}`); }
      }
    },
    removed(port: string) {
      for (const { profile } of leases.values()) if (profile?.port === port) removed.add(profile.fingerprint);
      for (const profile of profiles) if (profile.port === port) removed.add(profile.fingerprint);
    },
    async current(id: string, labels: Record<string, string>, running: boolean): Promise<boolean> {
      if (!hasWorkspaceUsbGrant(labels)) return true;
      const authorization = labels[workspaceDeviceAuthorizationLabel];
      const existing = leases.get(id);
      const lease = existing?.authorization === authorization ? existing : undefined;
      if (running && (!lease || lease.withdrawn)) return false;
      if (lease && !lease.profile && !lease.withdrawn) return true;
      try {
        if (!running && await previouslyDetached(id, authorization)) return true;
        const valid = !!await matching(labels);
        if (lease) lease.readFailed = false;
        return valid;
      } catch (error) {
        if (!lease) return false;
        // One failed read is not a disconnect for a running or admitted workspace. A definite mismatch is never retried here.
        const grace = !lease.readFailed;
        lease.readFailed = true;
        log(`Could not read USB identity for workspace ${id}: ${String(error)}`);
        return grace;
      }
    },
    async admit({ workspaceId, labels, recover, detached, peers }: UsbAdmission): Promise<boolean | undefined> {
      if (!hasWorkspaceUsbGrant(labels)) return;
      let profile: WorkspaceUsbProfile | undefined;
      const authorization = labels[workspaceDeviceAuthorizationLabel];
      const stayDetached = detached || await previouslyDetached(workspaceId, authorization);
      if (!stayDetached) {
        try { profile = await matching(labels); }
        catch (error) {
          if (!recover) throw error;
          throw new Error("Could not verify the USB connection. Retry Unpark; the grant has not changed.", { cause: error });
        }
      }
      if (!profile && !recover && !stayDetached) throw new Error("USB connection changed. Unpark to start without USB access.");
      if (profile && (peers.some(id => !leases.has(id)) || [...leases].some(([id, lease]) => id !== workspaceId && lease.profile?.port === profile.port))) throw new Error("This USB device is already in use by another workspace.");
      const marker = profile ? join(witnessDirectory(workspaceId), `${crypto.randomUUID()}.json`) : detachedMarker;
      // The witness path is unique to this admission, so a cached grant cannot be
      // re-enabled by creating a fresh grant for the same workspace later.
      await rm(witnessDirectory(workspaceId), { recursive: true, force: true });
      leases.set(workspaceId, { profile, authorization });
      try {
        if (!profile) await writeJsonAtomic(detachedPath(workspaceId, authorization), { detached: true }, { mode: 0o600 });
        await writeJsonAtomic(marker, { attached: !!profile }, { mode: 0o644 });
        await writeJsonAtomic(specPath(workspaceId), usbCdiSpec(workspaceId, profile, marker), { mode: 0o644 });
        if (profile && !await matching(labels)) throw new Error("USB connection changed while starting the workspace.");
      } catch (error) {
        await release(workspaceId);
        throw error;
      }
      return !profile;
    },
    async refresh() {
      await mkdir(paths.cdi, { recursive: true });
      try {
        const text = await readTextIfExists(paths.config);
        approvals = text === undefined ? [] : parseWorkspaceUsbConfig(text);
        lastError = undefined;
      } catch (error) {
        const message = String(error);
        if (lastError !== message) log(`Could not reload USB profiles; keeping the last valid approvals: ${message}`);
        lastError = message;
      }
      const next = await resolveUsbProfiles(approvals, read);
      // The fingerprint of a removed connection is relevant until a fresh connection takes its port.
      for (const fingerprint of removed) if (!next.some(profile => profile.fingerprint === fingerprint)) removed.delete(fingerprint);
      profiles = next.filter(profile => !isRemoved(profile));
      const signature = JSON.stringify(profiles);
      if (signature === published) return;
      await writeJsonAtomic(paths.catalogue, { version: 1, profiles }, { mode: 0o644 });
      published = signature;
    },
  };
}

/** A kernel USB-device removal, not an interface/driver event. Polling still covers missed events. */
export function removedUsbPort(line: string): string | undefined {
  const port = /^KERNEL\[[^\]]+\]\s+remove\s+\/[^\s]*\/([^/\s]+)\s+\(usb\)\s*$/.exec(line)?.[1];
  return port && isUsbPort(port) ? port : undefined;
}
