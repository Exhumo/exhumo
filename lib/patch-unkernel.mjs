#!/usr/bin/env node
// Compatibility entry point: Exhumo's unkernel patches (leak fix v2, JIT determinism) are no longer string edits in
// this file but reviewable patch files applied to a vendored upstream tarball: engine/patches/ (series), checked
// against engine/fork.json by engine/apply.mjs. This module keeps the old API (doctor, hunt) and CLI.
// Usage: node lib/patch-unkernel.mjs [path/to/unkernel]   (same as node engine/apply.mjs)
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { applyInPlace, installedDir } from "../engine/apply.mjs";

export const PINNED_UNKERNEL = "0.3.0-261129-61519ce";
export const unkernelDir = () => installedDir();

/** Whether the installed unkernel carries the JIT determinism patch (core.mjs: the JIT host of CPU 0). */
export function jitDeterministic(dir = unkernelDir()) {
  try { return readFileSync(join(dir, "dist/_chunks/core.mjs"), "utf8").includes("__unkernelJitDet"); } catch { return false; }
}
const part = (r, name) => { const x = r.report.find((p) => p.name.includes(name)); return !r.ok ? r.status : !x || x.state === "already in" ? "already patched" : "patched"; };
/** Bring the installed unkernel to Exhumo's engine fork. status starts with "NOT" when that failed. */
export function patchUnkernel(dir = unkernelDir()) {
  const r = applyInPlace(dir);
  return { path: join(dir, "dist/_chunks/core.mjs"), reap: part(r, "reap"), jit: part(r, "jit-determinism"), status: r.status, report: r.report };
}
export const patchJitDeterminism = (dir = unkernelDir()) => ({ status: patchUnkernel(dir).jit });

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { const r = patchUnkernel(process.argv[2]); console.error(`exhumo: unkernel: ${r.status} (${r.path})`); }
  catch (e) { console.error(`exhumo: could not patch unkernel: ${e.message}`); }
}
