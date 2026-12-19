import { dirname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";

// Standalone App candidates keep the built web assets in a public/ directory
// beside the executable. Source launches retain the existing checkout layout.
const publicRoot = import.meta.url.startsWith("file:///$bunfs/")
  ? pathToFileURL(join(dirname(process.execPath), "public") + sep)
  : new URL("../../public/", import.meta.url);

export function publicAssetUrl(path: string): URL {
  return new URL(`./${path.replace(/^\/+/, "")}`, publicRoot);
}
