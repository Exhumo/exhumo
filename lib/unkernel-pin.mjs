// The exact unkernel build exhumo's seeds and hashes are defined against. A seed is a function of
// (unkernel build, initrd, args, parameters): a different unkernel.wasm silently gives different runs, so exhumo
// refuses to run on anything else unless EXHUMO_ALLOW_UNPINNED=1 (and then records the mismatch in run.json).
// The build is Exhumo's frozen fork of unkernel (engine/: vendored upstream tarball + patches, engine/fork.json);
// this module checks the installed copy against it.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { sdkDir, forkManifest } from "../engine/index.mjs";

export const PIN = {
  version: "0.3.0-261129-61519ce",
  wasmSha256: "041e9575851adc93bd7f3b99a7e5fb00cc94db88326bff521371262de22270e9",
};

/** Directory of the unkernel package (Exhumo's engine fork) that exhumo's own modules resolve. */
export const unkernelDir = () => sdkDir();

// the JS host files our patches change: checked on every engine start (cheap: ~2 MB), the full tree by `exhumo doctor`
const HOST_FILES = ["dist/_chunks/core.mjs", "dist/_chunks/node.mjs", "dist/web.mjs"];
let cached = null;
/** -> { ok, version, wasmSha256, problems[] } */
export function checkUnkernel() {
  if (cached) return cached;
  const dir = unkernelDir();
  const version = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
  const wasmSha256 = createHash("sha256").update(readFileSync(join(dir, "dist", "unkernel.wasm"))).digest("hex");
  const problems = [];
  if (version !== PIN.version) problems.push(`unkernel version ${version}, exhumo is pinned to ${PIN.version}`);
  if (wasmSha256 !== PIN.wasmSha256) problems.push(`unkernel.wasm SHA-256 ${wasmSha256}, expected ${PIN.wasmSha256}`);
  // the guest JIT is on in every run (published hashes are JIT-on); unpatched, it makes runs depend on V8's GC timing
  const jitDet = readFileSync(join(dir, "dist", "_chunks", "core.mjs"), "utf8").includes("__unkernelJitDet");
  if (!jitDet) problems.push("unkernel's guest JIT is not patched for determinism (run: node engine/apply.mjs); same-seed runs could differ");
  const fork = forkManifest(), hostDiff = HOST_FILES.filter((f) => { try { return createHash("sha256").update(readFileSync(join(dir, ...f.split("/")))).digest("hex") !== fork.files[f]; } catch { return true; } });
  if (jitDet && hostDiff.length) problems.push(`unkernel's JS host is not Exhumo's engine fork (${hostDiff.join(", ")} differ from engine/fork.json; run: node engine/apply.mjs)`);
  cached = { ok: !problems.length, version, wasmSha256, jitDet, fork: !hostDiff.length, dir, problems };
  return cached;
}

/** Throws unless the pinned unkernel is installed (or EXHUMO_ALLOW_UNPINNED=1). */
export function assertPinned() {
  const c = checkUnkernel();
  if (!c.ok && process.env.EXHUMO_ALLOW_UNPINNED !== "1") {
    throw new Error(`${c.problems.join("; ")}. Seeds and hashes would not match anyone else's. Reinstall exhumo (npm ci), or set EXHUMO_ALLOW_UNPINNED=1 to run anyway.`);
  }
  return c;
}
