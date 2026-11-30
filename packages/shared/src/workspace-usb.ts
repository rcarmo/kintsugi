import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { readTextIfExists } from "@kintsugi/core";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

export const workspaceUsbConfig = "/data/supervisor/usb/profiles.json";
export const workspaceUsbCatalogue = "/run/kintsugi-host/usb-profiles-v1.json";
export const workspaceUsbCdiDirectory = "/run/kintsugi-system/usb-cdi";
export const workspaceUsbLabel = "com.kintsugi.usb";
export const workspaceUsbGrantLabel = "com.kintsugi.usb-grant";
export const workspaceUsbCdiKind = "kintsugi.dev/usb";
export const workspaceUsbIdSchema = Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,31}$" });
const portSchema = Type.String({ pattern: "^[1-9][0-9]{0,2}-[1-9][0-9]{0,2}(?:\\.[1-9][0-9]{0,2}){0,6}$" });
const usbIdSchema = Type.String({ pattern: "^[0-9a-f]{4}$" });
const accessSchema = Type.Union([Type.Literal("read-only"), Type.Literal("read-write")]);
const addressSchema = Type.String({ pattern: "^/dev/bus/usb/[0-9]{3}/[0-9]{3}$" });
const minorSchema = Type.Integer({ minimum: 1, maximum: 32_639 });
const fingerprintSchema = Type.String({ pattern: "^[0-9a-f]{64}$" });
const profileFields = { id: workspaceUsbIdSchema, label: Type.String({ minLength: 1, maxLength: 80 }), port: portSchema };
const approvalSchema = Type.Object({ ...profileFields, vendorId: usbIdSchema, productId: usbIdSchema, serial: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })), access: Type.Optional(accessSchema) }, { additionalProperties: false });
const profileSchema = Type.Object({ ...profileFields, address: addressSchema, minor: minorSchema, fingerprint: fingerprintSchema, access: accessSchema }, { additionalProperties: false });
const approvalList = Type.Object({ version: Type.Literal(1), profiles: Type.Array(approvalSchema, { maxItems: 32 }) }, { additionalProperties: false });
const catalogueSchema = Type.Object({ version: Type.Literal(1), profiles: Type.Array(profileSchema, { maxItems: 32 }) }, { additionalProperties: false });
export type WorkspaceUsbApproval = Static<typeof approvalSchema>;
export type WorkspaceUsbProfile = Static<typeof profileSchema>;
export type UsbConnection = Pick<WorkspaceUsbProfile, "address" | "fingerprint" | "minor"> & { vendorId: string; productId: string; serial: string | undefined };
const distinct = (values: string[]) => new Set(values).size === values.length;

export function parseWorkspaceUsbConfig(text: string): WorkspaceUsbApproval[] {
  const value = JSON.parse(text);
  if (!Value.Check(approvalList, value) || !distinct(value.profiles.map(p => p.id)) || !distinct(value.profiles.map(p => p.port))) throw new Error("Invalid USB profiles: each profile needs a unique ID and physical port");
  return value.profiles;
}

export function parseWorkspaceUsbCatalogue(text: string): WorkspaceUsbProfile[] {
  const value = JSON.parse(text);
  if (!Value.Check(catalogueSchema, value) || !distinct(value.profiles.map(p => p.id))) throw new Error("Invalid System USB catalogue");
  return value.profiles;
}

export function usbApprovalReceipt(profile: WorkspaceUsbProfile): string {
  return `${profile.id}-${profile.access === "read-only" ? "r" : "rw"}-${profile.fingerprint}`;
}

export function usbCdiName(workspaceId: string): string {
  return `workspace-${createHash("sha256").update(workspaceId).digest("hex").slice(0, 32)}`;
}

export function usbCdiDevice(workspaceId: string): string {
  return `${workspaceUsbCdiKind}=${usbCdiName(workspaceId)}`;
}

export function isUsbPort(port: string): boolean {
  return Value.Check(portSchema, port);
}

export async function readUsbConnection(port: string, paths = { devices: "/sys/bus/usb/devices", boot: "/proc/sys/kernel/random/boot_id" }): Promise<UsbConnection | undefined> {
  if (!isUsbPort(port)) return;
  const directory = join(paths.devices, port);
  try {
    const before = await stat(directory, { bigint: true });
    const [event, vendor, product, serial, deviceClass, authorized, boot] = await Promise.all([
      readTextIfExists(join(directory, "uevent")), readTextIfExists(join(directory, "idVendor")), readTextIfExists(join(directory, "idProduct")),
      readTextIfExists(join(directory, "serial")), readTextIfExists(join(directory, "bDeviceClass")), readTextIfExists(join(directory, "authorized")),
      readTextIfExists(paths.boot),
    ]);
    const after = await stat(directory, { bigint: true });
    if (before.ino !== after.ino || event === undefined || vendor === undefined || product === undefined || deviceClass === undefined || !boot?.trim() || deviceClass.trim() === "09" || authorized?.trim() !== "1") return;
    const attributes = new Map<string, string>();
    for (const line of event.split("\n")) {
      const separator = line.indexOf("=");
      if (separator > 0) attributes.set(line.slice(0, separator), line.slice(separator + 1));
    }
    const match = /^bus\/usb\/(\d{3})\/(\d{3})$/.exec(attributes.get("DEVNAME") ?? "");
    if (attributes.get("DEVTYPE") !== "usb_device" || attributes.get("MAJOR") !== "189" || !match) return;
    const bus = Number(match[1]), number = Number(match[2]);
    if (bus < 1 || number < 2 || number > 127 || bus !== Number(port.split("-", 1)[0])) return;
    const minor = (bus - 1) * 128 + number - 1;
    if (attributes.get("MINOR") !== String(minor)) return;
    const address = `/dev/${match[0]}`;
    const vendorId = vendor.trim(), productId = product.trim(), serialNumber = serial?.trim() || undefined;
    const fingerprint = createHash("sha256").update(JSON.stringify([boot.trim(), before.ino.toString(), port, address, vendorId, productId, serialNumber])).digest("hex");
    return { address, vendorId, productId, serial: serialNumber, fingerprint, minor };
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENODEV")) return;
    throw error;
  }
}

export async function usbConnectionMatches(profile: WorkspaceUsbProfile, read = readUsbConnection): Promise<boolean> {
  const device = await read(profile.port);
  return device?.fingerprint === profile.fingerprint && device.address === profile.address;
}

type Labels = Record<string, string | undefined>;
export const hasWorkspaceUsbGrant = (labels: Labels): boolean => labels[workspaceUsbLabel] !== undefined || labels[workspaceUsbGrantLabel] !== undefined;

export async function currentWorkspaceUsbProfile(labels: Labels, profiles: WorkspaceUsbProfile[], read = readUsbConnection): Promise<WorkspaceUsbProfile | undefined> {
  const profile = profiles.find(p => p.id === labels[workspaceUsbLabel] && usbApprovalReceipt(p) === labels[workspaceUsbGrantLabel]);
  return profile && await usbConnectionMatches(profile, read) ? profile : undefined;
}
