// cpu-runner.mjs: the SDK's secondary-CPU worker, run in the engine's own thread (exhumo --smp, lib/smp/detsmp.mjs).
// unkernel ships the CPU loop only as a worker source string inside dist/_chunks/node.mjs. Deterministic SMP needs it
// as a module in the main thread, with two hook points into Exhumo's virtual-time scheduler:
//   globalThis.__detsmp.instantiate(cpu, module, imports)   instead of WebAssembly.instantiate
//   globalThis.__detsmp.admit(cpu, start)                  around the idle wait before the CPU loop
// This is derived at run time (not a static patch of node.mjs): the SDK's own worker must stay unchanged for
// non-deterministic SMP. The derived source is pinned (engine/fork.json: smp.cpuRunnerSha256), so an edit to the SDK
// or to this derivation is detected instead of silently changing --smp runs.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

/** -> the derived module source (string) from the text of the SDK's dist/_chunks/node.mjs */
export function deriveCpuRunnerSource(nodeChunkText) {
  const s = nodeChunkText;
  const i = s.indexOf("/*unkernel-worker:cpu*/"), q = s.lastIndexOf('new Worker("', i) + 11;
  let j = q + 1; while (!(s[j] === '"' && s[j - 1] !== "\\")) j++;
  let src = JSON.parse(s.slice(q, j + 1));
  const sub = (a, b) => { if (!src.includes(a)) throw new Error("cpu worker source: anchor not found: " + a.slice(0, 60)); src = src.replace(a, b); };
  sub('import{parentPort as e}from"node:worker_threads";', "const e=null;");
  sub("M=await WebAssembly.instantiate(a,j)", "M=globalThis.__detsmp.instantiate(r,a,j)");
  sub("F(e.idle).then(", "globalThis.__detsmp.admit(r,()=>F(e.idle).then(");
  sub("${P} returned`)),D)", "${P} returned`)),D))");
  const tail = src.indexOf("const v=e;");
  return src.slice(0, tail) + "export{_ as runCpu};";
}
export const cpuRunnerSha256 = (src) => createHash("sha256").update(src).digest("hex");

let runCpuMod = null;
/** import the derived CPU runner (once per process) -> { runCpu } */
export async function loadCpuRunner(nodeChunkPath, expectSha256 = null) {
  if (runCpuMod) return runCpuMod;
  const src = deriveCpuRunnerSource(readFileSync(nodeChunkPath, "utf8"));
  if (expectSha256 && cpuRunnerSha256(src) !== expectSha256) throw new Error(`the in-thread CPU runner derived from ${nodeChunkPath} is not the pinned one (sha256 ${cpuRunnerSha256(src).slice(0, 16)}, fork ${expectSha256.slice(0, 16)}): not Exhumo's engine fork`);
  runCpuMod = await import("data:text/javascript;base64," + Buffer.from(src).toString("base64"));
  return runCpuMod;
}
