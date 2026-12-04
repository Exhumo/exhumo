// smp-web.js: the browser side of --smp (exhumo-smp-1) for the viewer's engine worker. lib/smp/core.mjs is the
// scheduler and the hooks (the same file exhumo runs in Node through lib/smp/detsmp.mjs); this file is what Node gets
// from its platform there:
//   * the SMP kernel: extracted from the engine's unkernel.wasm (smpKernelFromBundle) and rewritten by
//     engine/smp/wasmrw.mjs, in this tab; its SHA-256 must be the capsule's engine.smpKernel (the reporter's module);
//   * the secondary CPUs: the SDK's web CPU worker source, patched like detsmp.mjs patches the Node one, run on THIS
//     thread (a CPU "worker" the SDK asks for is a stand-in that runs it here, under the virtual-time scheduler);
//   * the platform: the web SDK's own createKernel.
// The SMP kernel's memory is shared, so the page must be cross-origin isolated (smpBlocker says so otherwise).
const hex = async (b) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");

/** null when this thread can run an SMP kernel, else why not */
export function smpBlocker() {
  if (typeof WebAssembly.Suspending !== "function" || typeof WebAssembly.promising !== "function") return "this browser has no WebAssembly JSPI (Chrome or Edge 137 or later)";
  if (typeof SharedArrayBuffer !== "function" || globalThis.crossOriginIsolated === false) return "--smp capsules need a cross-origin isolated page (the SMP kernel's memory is shared): serve the directory with the headers Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp, or let the viewer's service worker add them (open the page over https or from localhost)";
  if (typeof Atomics.waitAsync !== "function") return "this browser has no Atomics.waitAsync";
  return null;
}

/** the SDK's web CPU runner, patched as lib/smp/detsmp.mjs patches the Node one: instantiate and start through core */
async function cpuRunner(sdk) {
  const s = await (await fetch(sdk)).text();
  const i = s.indexOf("/*unkernel-worker:webcpu*/"); if (i < 0) throw new Error("smp: the engine has no web CPU worker source");
  const q = s.lastIndexOf('inlineCpuUrl("', i) + 13;
  let j = q + 1; while (!(s[j] === '"' && s[j - 1] !== "\\")) j++;
  let src = JSON.parse(s.slice(q, j + 1));
  const sub = (a, b) => { if (!src.includes(a)) throw new Error("smp: cpu worker source: anchor not found: " + a.slice(0, 60)); src = src.replace(a, b); };
  sub("M=await WebAssembly.instantiate(a,j)", "M=globalThis.__detsmp.instantiate(r,a,j)");
  sub("F(t.idle).then(", "globalThis.__detsmp.admit(r,()=>F(t.idle).then(");
  sub("${P} returned`)),D)", "${P} returned`)),D))");
  const tail = src.indexOf("const _=globalThis;"); if (tail < 0) throw new Error("smp: cpu worker source: no tail anchor");
  src = src.slice(0, tail) + "export{g as runCpu};";
  const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
  try { return await import(url); } finally { URL.revokeObjectURL(url); }
}

/**
 * makeSmpBoot({ sdk, kernelBytes, expectSha }) -> { boot(o), sha, ms }: boot(o) is lib/smp/detsmp.mjs boot(o) for
 * this browser worker. Throws when the rewritten module's hash is not expectSha (another engine build).
 */
export async function makeSmpBoot({ sdk, lib, kernelBytes, expectSha = null, rewritten = null }) {
  const why = smpBlocker(); if (why) throw new Error(why);
  const t0 = performance.now();
  const core = await import(new URL("_chunks/core.mjs", sdk).href);
  const smpCore = await import(new URL("smp/core.mjs", lib).href);
  // rewritten: { bytes, slots } from an earlier run of this page (re-runs skip the rewrite; the hash is checked again)
  let r = rewritten;
  if (!r) { const { rewrite } = await import(new URL("../engine/smp/wasmrw.mjs", lib).href); r = rewrite(await core.smpKernelFromBundle(new Uint8Array(kernelBytes))); }
  const sha = (await hex(r.bytes)).slice(0, 12);
  if (expectSha && sha !== expectSha) throw new Error(`smp: the SMP kernel rewritten here is ${sha}, the capsule's is ${expectSha} (another engine build or rewriter)`);
  smpCore.setSlots(r.slots);
  const module = await WebAssembly.compile(r.bytes);
  const { runCpu } = await cpuRunner(sdk);
  const web = await import(sdk);
  const tReady = performance.now();
  // the SDK starts each secondary CPU with new Worker(<its source>, { name: "unkernel-cpuN" }): those become
  // stand-ins that hand the init message to the spawner core.mjs installs (which runs the CPU on this thread)
  let spawn = null;
  const RealWorker = globalThis.Worker;
  class CpuStandIn {
    constructor() { this.l = { message: [], error: [], messageerror: [] }; this.h = null; }
    addEventListener(t, f, o) { (this.l[t] ||= []).push({ f, once: !!o?.once }); if (t === "message" && !o?.once && !this.h) { this.h = true; this._flush(); } }
    removeEventListener() {}
    _emit(t, data) { const ls = this.l[t] || []; this.l[t] = ls.filter((x) => !x.once); for (const x of ls) x.f(t === "message" ? { data } : data); }
    _flush() { if (!this.ch) return; this.ch.listen({ message: (m) => this._emit("message", m), error: (e) => this._emit("error", e) }); }
    postMessage(init) { this.ch = spawn(init); if (this.h) this._flush(); }
    terminate() {}
  }
  globalThis.Worker = function (url, opts) { return /^unkernel-cpu/.test(opts?.name || "") ? new CpuStandIn() : new RealWorker(url, opts); };
  return {
    sha, ms: Math.round(tReady - t0), rewritten: rewritten ? null : { bytes: r.bytes, slots: r.slots },
    boot: (o) => smpCore.bootOn(o, { module, runCpu, core, spawnCpu: (fn) => { spawn = fn; }, createKernel: (opts) => web.createKernel({ ...opts, memoryFallbackMiB: [] }) }),
  };
}
