import { workspaceDeviceAuthorizationLabel } from "../../../packages/shared/src/workspace-devices.ts";
import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentWorkspaceUsbProfile, parseWorkspaceUsbCatalogue, parseWorkspaceUsbConfig, readUsbConnection, usbApprovalReceipt, usbCdiName, workspaceUsbGrantLabel, workspaceUsbLabel, type WorkspaceUsbProfile } from "../../../packages/shared/src/workspace-usb.ts";
import { createWorkspaceUsbController, removedUsbPort, resolveUsbProfiles, usbCdiSpec, usbDetachedPath } from "./workspace-usb.ts";

const approval = { id: "probe", label: "USB probe", port: "2-1.3", vendorId: "1234", productId: "abcd", serial: "fixture" };
const parse = (profiles: Array<Partial<typeof approval> & { device?: string }>) => parseWorkspaceUsbConfig(JSON.stringify({ version: 1, profiles }));

test("USB approvals allow one physical port, never a root hub, interface, or caller-supplied device path", () => {
  expect(parse([approval])).toEqual([approval]);
  for (const port of ["usb2", "2-0", "2-1.3:1.0", "../2-1", "/dev/bus/usb/002/004"]) expect(() => parse([{ ...approval, port }])).toThrow();
  expect(() => parse([{ ...approval, device: "/dev/sda" }])).toThrow();
  expect(() => parse([approval, { ...approval, id: "duplicate-port" }])).toThrow();
  expect(() => parse([approval, { ...approval, port: "2-2" }])).toThrow();
});

test("a connection is qualified by kernel identity, disallows hubs, and changes on replug or boot", async () => {
  const root = await mkdtemp(join(tmpdir(), "kintsugi-usb-sysfs-"));
  try {
    const wired = join(root, approval.port), boot = join(root, "boot-id");
    const add = async (deviceClass = "00") => {
      await mkdir(wired);
      for (const [name, content] of Object.entries({ uevent: "DEVTYPE=usb_device\nDEVNAME=bus/usb/002/004\nMAJOR=189\nMINOR=131\n", idVendor: "1234", idProduct: "abcd", serial: "fixture", bDeviceClass: deviceClass, authorized: "1" })) await writeFile(join(wired, name), content);
    };
    await writeFile(boot, "boot-a");
    await add();
    const read = (port: string) => readUsbConnection(port, { devices: root, boot });
    const first = (await read(approval.port))!;
    expect(first.address).toBe("/dev/bus/usb/002/004");
    expect(first.minor).toBe(131);
    const profiles = await resolveUsbProfiles([approval], read);
    expect(profiles).toHaveLength(1);
    const labels = { [workspaceUsbLabel]: approval.id, [workspaceUsbGrantLabel]: usbApprovalReceipt(profiles[0]!) };
    expect(await currentWorkspaceUsbProfile(labels, profiles, read)).toEqual(profiles[0]);
    expect(await currentWorkspaceUsbProfile(labels, [], read)).toBeUndefined();
    await writeFile(join(wired, "authorized"), "0");
    expect(await currentWorkspaceUsbProfile(labels, profiles, read)).toBeUndefined();
    await rename(wired, `${wired}-old`);
    expect(await currentWorkspaceUsbProfile(labels, profiles, read)).toBeUndefined();
    await add();
    expect(await currentWorkspaceUsbProfile(labels, profiles, read)).toBeUndefined();
    const next = (await read(approval.port))!;
    expect(next.address).toBe(first.address);
    expect(next.fingerprint).not.toBe(first.fingerprint);
    await writeFile(boot, "boot-b");
    expect((await read(approval.port))!.fingerprint).not.toBe(next.fingerprint);
    await writeFile(join(wired, "bDeviceClass"), "09");
    expect(await read(approval.port)).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("matching verifies VID, PID and optional serial; CDI maps the numeric usbfs node only", async () => {
  const connection = { address: "/dev/bus/usb/002/004", fingerprint: "a".repeat(64), vendorId: "1234", productId: "abcd", serial: "fixture", minor: 131 };
  const read = async () => connection;
  for (const wrong of [{ vendorId: "4321" }, { productId: "dcba" }, { serial: "different" }]) {
    expect(await resolveUsbProfiles([{ ...approval, ...wrong }], read)).toEqual([]);
  }
  expect(await resolveUsbProfiles([approval], async () => undefined)).toEqual([]);
  const [profile] = await resolveUsbProfiles([approval], read);
  const spec = usbCdiSpec("one", profile!, "/test/marker");
  expect(spec.devices[0]!.containerEdits.deviceNodes).toEqual([{ path: connection.address, type: "c", major: 189, minor: 131, permissions: "r", fileMode: 0o444 }]);
  const rw: WorkspaceUsbProfile = { ...profile!, access: "read-write" };
  expect(usbCdiSpec("one", rw, "/test/marker").devices[0]!.containerEdits.deviceNodes?.[0]).toMatchObject({ permissions: "rw", fileMode: 0o666 });
  expect(await currentWorkspaceUsbProfile({ [workspaceUsbLabel]: approval.id, [workspaceUsbGrantLabel]: usbApprovalReceipt(rw) }, [profile!], read)).toBeUndefined();
});

test("kernel detach lines speed up checks but interface and hub events do not withdraw leases", () => {
  expect(removedUsbPort("KERNEL[123.456] remove   /devices/platform/example/usb2/2-1.3 (usb)")).toBe("2-1.3");
  expect(removedUsbPort("KERNEL[123.456] remove   /devices/platform/example/usb2/2-1.3:1.0 (usb)")).toBeUndefined();
  expect(removedUsbPort("UDEV [123.456] remove   /devices/platform/example/usb2/2-1.3 (usb)")).toBeUndefined();
  expect(removedUsbPort("KERNEL[123.456] add   /devices/platform/example/usb2/2-1.3 (usb)")).toBeUndefined();
});

test("leases are exclusive, fail closed on detach, and can explicitly resume the same container without USB", async () => {
  const root = await mkdtemp(join(tmpdir(), "kintsugi-usb-controller-"));
  try {
    const paths = { config: join(root, "profiles.json"), catalogue: join(root, "catalogue.json"), cdi: join(root, "cdi"), detached: join(root, "detached") };
    let broken = false;
    const connection = { address: "/dev/bus/usb/002/004", fingerprint: "a".repeat(64), vendorId: "1234", productId: "abcd", serial: "fixture", minor: 131 };
    const messages: string[] = [];
    const controller = createWorkspaceUsbController(message => messages.push(message), paths, async () => {
      if (broken) throw new Error("sysfs unavailable");
      return connection;
    });
    await writeFile(paths.config, JSON.stringify({ version: 1, profiles: [approval] }));
    await controller.refresh();
    const [profile] = parseWorkspaceUsbCatalogue(await readFile(paths.catalogue, "utf8"));
    const labels = { [workspaceUsbLabel]: approval.id, [workspaceUsbGrantLabel]: usbApprovalReceipt(profile!) };
    const request = { workspaceId: "one", labels, recover: false, detached: false, peers: [] };
    expect(await controller.admit(request)).toBe(false);
    const path = join(paths.cdi, `${usbCdiName("one")}.json`);
    const attached = JSON.parse(await readFile(path, "utf8"));
    const witness: string = attached.devices[0].containerEdits.mounts[0].hostPath;
    expect(JSON.parse(await readFile(witness, "utf8"))).toEqual({ attached: true });
    // A queued-but-not-yet-inspected start still owns its published lease.
    await expect(controller.admit({ ...request, workspaceId: "two" })).rejects.toThrow("already in use");
    await writeFile(paths.config, "{incomplete");
    await controller.refresh();
    expect(messages.some(message => message.includes("last valid approvals"))).toBe(true);
    expect(await controller.current("one", labels, true)).toBe(true);
    broken = true;
    await expect(controller.admit({ ...request, recover: true })).rejects.toThrow("Retry Unpark");
    expect(await readFile(witness, "utf8")).toContain("true");
    expect(await controller.current("one", labels, false)).toBe(true);
    expect(await controller.current("one", labels, true)).toBe(false);
    broken = false;
    controller.removed(approval.port);
    expect(await controller.current("one", labels, true)).toBe(false);
    await controller.release("one");
    await expect(controller.admit(request)).rejects.toThrow("Unpark to start without USB access");
    expect(await controller.admit({ ...request, recover: true })).toBe(true);
    expect(await controller.current("one", labels, true)).toBe(true);
    const spec = JSON.parse(await readFile(path, "utf8"));
    await expect(readFile(witness, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(spec.devices[0].containerEdits.deviceNodes).toBeUndefined();
    expect(spec.devices[0].containerEdits.mounts[0].containerPath).toBe(usbDetachedPath);
    expect(spec.devices[0].containerEdits.mounts[0].options).toContain("ro");
    // A new System controller may discover the original device again, but must not
    // switch the same workspace back to live USB after the user recovered detached.
    await writeFile(paths.config, JSON.stringify({ version: 1, profiles: [approval] }));
    const restarted = createWorkspaceUsbController(() => {}, paths, async () => connection);
    await restarted.refresh();
    expect(await restarted.current("one", labels, false)).toBe(true);
    expect(await restarted.admit(request)).toBe(true);
    expect(JSON.parse(await readFile(join(paths.cdi, `${usbCdiName("one")}.json`), "utf8")).devices[0].containerEdits.deviceNodes).toBeUndefined();
    // An explicit new approval for this workspace can attach the current device again.
    const renewed = { ...labels, [workspaceDeviceAuthorizationLabel]: "new-approval" };
    expect(await restarted.admit({ ...request, labels: renewed })).toBe(false);
    expect(await restarted.current("one", renewed, true)).toBe(true);
  } finally { await rm(root, { recursive: true, force: true }); }
});
