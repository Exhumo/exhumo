// Where the Exhumo CLI lives. Inside the package (lib/integrations/) it is two levels up; standalone it is
// $EXHUMO_ROOT, or a sibling checkout named exhumo.
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const CANDIDATES = [process.env.EXHUMO_ROOT, resolve(here, "../.."), resolve(here, "../../exhumo")].filter(Boolean);
export const PRODUCT = CANDIDATES.find((d) => existsSync(join(d, "lib", "atlas", "atlas.mjs")) && existsSync(join(d, "bin", "exhumo.mjs"))) || null;
export const CLI = PRODUCT && join(PRODUCT, "bin", "exhumo.mjs");
export const PUBLIC_ATLAS = PRODUCT && join(PRODUCT, "atlas", "public");

let atlasMod = null;
export async function loadAtlasModule() {
  if (!PRODUCT) throw new Error("Exhumo not found: set EXHUMO_ROOT to the package directory");
  atlasMod ??= await import(pathToFileURL(join(PRODUCT, "lib", "atlas", "atlas.mjs")).href);
  return atlasMod;
}
export async function galleryRefs() {
  try { const { readFileSync } = await import("node:fs"); return JSON.parse(readFileSync(join(PRODUCT, "docs", "refs.json"), "utf8")); } catch { return { cases: [] }; }
}
