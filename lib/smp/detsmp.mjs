// detsmp.mjs: deterministic SMP for exhumo (--smp, clock exhumo-smp-1). All vCPUs of the SMP unkernel run on ONE host
// thread: each CPU is an instance of the rewritten SMP kernel (engine/smp/wasmrw.mjs: memory.atomic.wait32/notify -> call_indirect
// into host hooks; the emulator slice -> a per-instance global), scheduled cooperatively through JSPI by a virtual-time
// scheduler:
//   T_c = user icount_c * nsi + kernel count_c * nsk + eps * clock reads_c (+ idle: a CPU woken from a wait jumps to its wake time)
//   always run the runnable CPU with the lowest T; a quantum ends at a user slice end after Q instructions (seeded);
//   clock reads return max(G, T_c) (G = latest value returned on any CPU: one coherent monotonic clock);
//   wait32 blocks until notified / its word changes / its timeout (virtual); notify makes waiters runnable.
// Host devices in virtual time (HostVT): the run is one microtask chain, so a real-time host event can only be seen where
// the scheduler lets it in. An async disk op (a disk method that returns a Promise) gets a virtual due time when the guest
// issues it (issuer's T + seeded latency) and is released, in issue order, at the first scheduling decision whose next
// virtual time is >= due; if the real I/O is not finished then, the scheduler waits for it. S.host.at(vms, fn) runs a
// host action (e.g. console input) at a virtual time. Other IRQs raised from outside a scheduler point are counted in
// host.st.external (such a run is not claimed deterministic).
import { readFileSync, existsSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Engine from "../../engine/index.mjs";
import { bootOn, setSlots } from "./core.mjs";
export { Sched, HostVT } from "./core.mjs";
// the scheduler, the hooks and the boot sequence are in core.mjs (no Node.js import: the browser viewer runs them
// too); this file is the Node.js side: the rewritten module's cache, the SDK's CPU runner and the Node platform. The
// SMP kernel rewriter, the hook thunks and the CPU runner are on the engine side (engine/index.mjs, docs/engine-interface.md).
const { rewrite } = Engine;
const U = (p) => Engine.sdkFileUrl(p);
const CACHE = process.env.EXHUMO_SMP_CACHE || join(tmpdir(), "exhumo-smp");

// --- the rewritten kernel module ---------------------------------------------------------------------------------
let MOD = null;
export async function smpModule(cacheDir = CACHE) {
  if (MOD) return MOD;
  const core = await import(U("_chunks/core.mjs"));
  let b = Engine.kernelWasmBytes(); b = (await core.gunzipIfNeeded?.(b)) ?? b;
  const rwSrc = Engine.rewriterSource();
  const key = createHash("sha256").update(b).update(rwSrc).digest("hex").slice(0, 16);
  const p = join(cacheDir, `smp-rw-${key}.wasm`), pj = p.replace(/\.wasm$/, ".json");
  if (!existsSync(p) || !existsSync(pj)) {
    const smp = await core.smpKernelFromBundle(new Uint8Array(b));
    const r = rewrite(smp); mkdirSync(cacheDir, { recursive: true });
    const tmp = `${p}.${process.pid}.tmp`; // atomic: parallel engine processes may build it at the same time
    writeFileSync(tmp + ".json", JSON.stringify({ slots: r.slots })); renameSync(tmp + ".json", pj);
    writeFileSync(tmp, r.bytes); renameSync(tmp, p);
  }
  setSlots(JSON.parse(readFileSync(pj, "utf8")).slots);
  const bytes = readFileSync(p);
  MOD = { module: new WebAssembly.Module(bytes), sha: createHash("sha256").update(bytes).digest("hex").slice(0, 12) };
  return MOD;
}

// --- in-thread secondary CPUs: the SDK's CPU worker source, run here (engine/smp/cpu-runner.mjs) ------------------
const loadCpuRunner = () => Engine.loadCpuRunner();

export async function boot(o) {
  const { module } = await smpModule();
  const { runCpu } = await loadCpuRunner();
  const core = await import(U("_chunks/core.mjs"));
  const nodeChunk = await import(U("_chunks/node.mjs"));
  const platform = nodeChunk.nodePlatform(new URL(U("unkernel.wasm")));
  return bootOn(o, { module, runCpu, core, spawnCpu: (fn) => { platform.spawnCpu = fn; }, createKernel: (opts) => core.createKernelOn(platform, opts) });
}
