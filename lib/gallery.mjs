// The replay gallery: real crashes from public issues, as (image SHA-256, args, seed, expected hash) records in
// docs/refs.json. `exhumo gallery` lists them, `exhumo gallery replay <case>` checks the image and replays the seed
// with --expect, `exhumo gallery verify` replays every entry whose image is available.
import { readFileSync, existsSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { canonClock } from "./hunt.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const REFS = join(ROOT, "docs", "refs.json");
// clock names are read through canonClock (aliases of the same clock, same hashes)
const canon = canonClock;
export function loadRefs(f = REFS) {
  const r = JSON.parse(readFileSync(f, "utf8"));
  if (r.engine) { r.engine.model = canon(r.engine.model); if (r.engine.params?.clock !== undefined) r.engine.params.clock = canon(r.engine.params.clock); }
  return r;
}

/** Where images are looked up, in order: --images, $EXHUMO_GALLERY, the package's gallery/, examples/real-bugs/images. */
export function imageDirs(o = {}) {
  return [o.images, process.env.EXHUMO_GALLERY, join(ROOT, "gallery"), join(ROOT, "examples", "real-bugs", "images"), "."].filter(Boolean).map((d) => resolve(d));
}

export function findCase(refs, name) {
  const n = String(name).toLowerCase().replace(/^#/, "");
  return refs.cases.find((c) => [c.case, c.image, c.issue].some((x) => String(x).toLowerCase() === n || String(x).toLowerCase().replace(/[^a-z0-9]/g, "") === n.replace(/[^a-z0-9]/g, "")));
}

const sha256 = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");

/** -> { path, sha256, ok } or { path: null } */
export function locateImage(entry, o = {}) {
  for (const d of imageDirs(o)) {
    const p = join(d, entry.file);
    if (existsSync(p)) { const s = sha256(p); return { path: p, sha256: s, ok: s === entry.sha256 }; }
  }
  return { path: null };
}
