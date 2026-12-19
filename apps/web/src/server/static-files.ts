import { designSystemStaticFiles } from "@kintsugi/design-system/assets";
import type { StaticFileContribution } from "@kintsugi/shared";
import { workspaceProvisioningStaticFiles } from "@kintsugi/workspace/server/provisioning";
import { workspaceModules } from "./workspace-modules.generated.ts";
import { publicAssetUrl } from "./public-assets.ts";

export type StaticFileEntry = StaticFileContribution;
interface StaticFileRegistry {
  [path: string]: StaticFileEntry;
}

function workspaceModuleStaticFiles(): Record<string, StaticFileEntry> {
  return Object.fromEntries(workspaceModules.flatMap((module) => Object.entries(module.staticFiles ?? {})));
}

const moduleFiles = workspaceModuleStaticFiles();

export const clientEntrypoints: StaticFileRegistry = {
  "/layout.js": { url: new URL("../client/layout-startup.ts", import.meta.url), contentType: "text/javascript; charset=utf-8", bundle: "iife" },
  "/workspace.js": { url: new URL("../client/workspace.ts", import.meta.url), contentType: "text/javascript; charset=utf-8" },
  "/design-system.js": { url: new URL("../../../../packages/design-system/catalogue/client.ts", import.meta.url), contentType: "text/javascript; charset=utf-8" },
  ...Object.fromEntries(Object.entries(moduleFiles).filter(([, entry]) => entry.bundle)),
};

export const fingerprintedStaticFiles: StaticFileRegistry = {
  "/brand/artwork.png": { url: publicAssetUrl("brand/artwork.png"), contentType: "image/png" },
  "/icon-192.png": { url: publicAssetUrl("icon-192.png"), contentType: "image/png" },
  "/icon-512.png": { url: publicAssetUrl("icon-512.png"), contentType: "image/png" },
  "/icon-maskable-512.png": { url: publicAssetUrl("icon-maskable-512.png"), contentType: "image/png" },
  "/favicon-32.png": { url: publicAssetUrl("favicon-32.png"), contentType: "image/png" },
  "/apple-touch-icon.png": { url: publicAssetUrl("apple-touch-icon.png"), contentType: "image/png" },
  "/manifest.webmanifest": { url: publicAssetUrl("manifest.webmanifest"), contentType: "application/manifest+json; charset=utf-8" },
  "/service-worker.js": { url: new URL("../client/service-worker.js", import.meta.url), contentType: "text/javascript; charset=utf-8" },
  "/style.css": { url: publicAssetUrl("style.css"), contentType: "text/css; charset=utf-8" },
  ...designSystemStaticFiles,
  ...workspaceProvisioningStaticFiles,
  ...Object.fromEntries(Object.entries(moduleFiles).filter(([, entry]) => !entry.bundle)),
};

export const legacyStaticFiles: StaticFileRegistry = {
  "/workspace.js": { url: publicAssetUrl("workspace.js"), contentType: "text/javascript; charset=utf-8" },
  ...fingerprintedStaticFiles,
};
