// engine/index.mjs: the one door between Exhumo's own layer (lib/: clocks, scheduler, search, explain, share, cert,
// atlas, integrations) and the engine layer (engine/: unkernel's kernel wasm and JS host as Exhumo's frozen fork, our
// patches to them, and the SMP kernel rewriter). Specification: docs/engine-interface.md. Licensing: docs/licensing.md.
//
// Importing this module has no side effect and does NOT load unkernel: Exhumo's engines install their virtual clock
// before the SDK is first imported (loadSdk), and the order matters for every hash.
import { readFileSync, existsSync, copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ENGINE_DIR, forkManifest, installedDir } from "./apply.mjs";
import { loadCpuRunner as loadCpuRunnerFrom } from "./smp/cpu-runner.mjs";

export { forkManifest, ENGINE_DIR };
export { rewrite, scan, sections } from "./smp/wasmrw.mjs";
export { thunkModule } from "./smp/thunks.mjs";

let DIR = null;
/** root directory of the installed fork (node_modules/unkernel, or the copy bundled in Exhumo's npm package) */
export const sdkDir = () => (DIR ??= installedDir());
/** file: URL of a file under the fork's dist/ (e.g. "_chunks/core.mjs", "unkernel.wasm") */
export const sdkFileUrl = (rel) => pathToFileURL(join(sdkDir(), "dist", ...rel.split("/"))).href;
export const sdkFilePath = (rel) => join(sdkDir(), "dist", ...rel.split("/"));
/** the installed fork's package version (recorded in run.json and certificates) */
export const sdkVersion = () => JSON.parse(readFileSync(join(sdkDir(), "package.json"), "utf8")).version;
/** the JS host (unkernel's public API: createKernel, loadKernelModule, encodeSnapshot, decodeSnapshot, ...) */
export const loadSdk = () => (process.env.EXHUMO_ENGINE_DIR ? import(sdkFileUrl("node.mjs")) : import("unkernel"));
/** one of the SDK's internal chunks ("core.mjs": Kernel, createKernelOn, smpKernelFromBundle, gunzipIfNeeded;
 *  "node.mjs": nodePlatform). Internal API: pinned by the fork, listed in docs/engine-interface.md. */
export const loadSdkChunk = (name) => import(sdkFileUrl(`_chunks/${name}`));
/** the kernel module bytes (dist/unkernel.wasm, GPL-2.0: Linux + kwemu + BusyBox initramfs) */
export const kernelWasmBytes = () => readFileSync(sdkFilePath("unkernel.wasm"));
/** source bytes of the SMP rewriter (part of the SMP module cache key) */
export const rewriterSource = () => readFileSync(join(ENGINE_DIR, "smp", "wasmrw.mjs"));
/** the SDK's CPU worker loop as an in-thread module, with the __detsmp hooks (see smp/cpu-runner.mjs) */
export const loadCpuRunner = () => loadCpuRunnerFrom(sdkFilePath("_chunks/node.mjs"), process.env.EXHUMO_ALLOW_UNPINNED === "1" ? null : forkManifest().smp?.cpuRunnerSha256);

// ------------------------------------------------------------------------------------------------ distribution
/** files that must travel with unkernel.wasm wherever it is distributed (docs/licensing.md) */
export const GPL_NOTICE_FILES = ["GPL-SOURCE.md", "SOURCE-DOWNLOAD.txt", "SOURCES.md", "corresponding-source.sha256"];
/** copy the fork's licences and the GPL source notices into dir (next to a shipped unkernel.wasm) -> file names */
export function copyEngineNotices(dir) {
  mkdirSync(dir, { recursive: true });
  const out = [];
  for (const f of ["LICENSE", "LICENSE-MIT", "THIRD-PARTY.md"]) if (existsSync(join(sdkDir(), f))) { copyFileSync(join(sdkDir(), f), join(dir, f)); out.push(f); }
  for (const f of GPL_NOTICE_FILES) { copyFileSync(join(ENGINE_DIR, "gpl", f), join(dir, f)); out.push(f); }
  return out;
}
