// replay-core.js: one capsule run, for the browser viewer (worker.js) and for Node (lib/share-trace.mjs).
// The SAME file runs in both, so the clock is the same code. Three engines, chosen by the capsule's clock:
//   exhumo-clock-1 (the default, every published reference): as in lib/engine.mjs (step clock):
//     every performance.now() is one draw: V += step * (1 + jitter * u) (+ jump ms with probability chaos);
//     Date.now() = 1796000000000 + floor(V); setTimeout(fn, ms <= 1000 s) advances V by ms and fires at once;
//     crypto.getRandomValues = a seeded xorshift64; both generators are seeded from the seed at the start of the run.
//   explore / faithful (exhumo-clock-2 profiles, with or without --pp precision preemption): lib/clock2.mjs and
//     lib/pp.mjs themselves (the bundle carries them next to viewer/, at the same relative path as in the package):
//     only the guest's clock reads move time, so host speed and host-side reads do not change the run.
//   exhumo-smp-1 (--smp N): lib/smp/core.mjs, the scheduler lib/smp/detsmp.mjs runs in Node; N vCPUs on this thread
//     through JSPI. The caller hands over the platform part (env.bootSmp): detsmp.boot in Node, viewer/smp-web.js in
//     a browser worker (which needs a cross-origin isolated page: the SMP kernel's memory is shared).
// exhumo-park-1 and fork-mode runs (--at) replay in Node only (exhumo capsule verify); browserSupport() says why.
// Besides the run, it records WHEN each piece of console output appeared: the number of clock reads so far (n) and
// the virtual time (V, ms). That is the timeline of the capsule. Recording it reads nothing and draws nothing.
// stopAt: { reads: N } ends the run at the first clock read >= N (a seek by re-execution: the same run, cut there).

const M64 = (1n << 64n) - 1n;

/** Install exhumo-clock-1 on globalThis (once per realm). Returns the clock state. */
export function installClock(p) {
  const g = globalThis;
  if (g.__exhumoShareClock) { g.__exhumoShareClock.set(p); return g.__exhumoShareClock; }
  const realNow = g.performance.now.bind(g.performance), rst = g.setTimeout.bind(g);
  const S = { V: 0, n: 0, s: 1n, j: 1, chaos: 0, step: 0.02, jitter: 1, jump: 4, onRead: null, realNow, rst };
  S.set = (q) => { S.step = +(q.step ?? 0.02); S.jitter = +(q.jitter ?? 1); S.jump = +(q.jump ?? 4); S.chaos = +(q.chaos ?? 0); };
  S.set(p);
  const rj = () => { let j = S.j; j ^= j << 13; j >>>= 0; j ^= j >>> 17; j ^= j << 5; j >>>= 0; S.j = j; return j / 4294967296; };
  g.performance.now = () => { S.V += S.step * (1 + S.jitter * rj()) + (S.chaos && rj() < S.chaos ? S.jump : 0); S.n++; if (S.onRead) S.onRead(); return S.V; };
  Date.now = () => 1796000000000 + Math.floor(S.V);
  g.setTimeout = (fn, ms = 0, ...a) => { if (ms > 0 && ms <= 1000) { S.V += ms; ms = 0; } return rst(fn, ms, ...a); };
  g.crypto.getRandomValues = (a) => { const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength); let s = S.s; for (let i = 0; i < u.length; i++) { s ^= (s << 13n) & M64; s ^= s >> 7n; s ^= (s << 17n) & M64; u[i] = Number(s & 255n); } S.s = s; return a; };
  S.seed = (seed) => { S.V = 0; S.n = 0; S.s = BigInt(seed) * 0x9e3779b97f4a7c15n & M64 || 1n; S.j = (seed * 2654435761) >>> 0 || 1; };
  g.__exhumoShareClock = S;
  return S;
}

export const cmdlineOf = (c) => `console=hvc0 rdinit=/init quiet ${c.params.kenv || ""} -- /prog ${(c.args || []).join(" ")}`;
/** The lines that make the hash (lib/engine.mjs): no kernel log lines ("[ ..."), no KA_DONE marker. */
export const hashLines = (out) => out.split(/\r?\n/).filter((l) => l && !/^\[|KA_DONE/.test(l));
export const verdictOf = (out) => { const done = out.includes("KA_DONE"); const fail = !done || /(^|[^A-Za-z])BUG\b|status=[1-9]/.test(out); return !done ? "TOUT" : fail ? "FAIL" : "ok"; };
export const signatureOf = (out) => (out.match(/^(panic: .*|fatal error: .*|WARNING: DATA RACE.*|Segmentation fault.*|thread '.*' panicked.*)$/m) || [])[1]?.slice(0, 160) ?? null;
export async function hash12(out) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(hashLines(out).join("\n"))));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 12);
}

/**
 * Run the capsule's seed once. capsule: { seed, args, params: { chaos, jump, step, jitter, mem, kenv } }.
 * env: { createKernel, initrd (Uint8Array), kernel? (what createKernel takes as kernel, browser only), tmo (ms) }.
 * onChunk(text, n, V) for each piece of output. Returns { out, chunks: [[n, V, text]], status, hash, reads, vms, stopped }.
 */
export async function runCapsule(capsule, env, opts = {}) {
  const P = capsule.params; const why = browserSupport(P, { node: !env.browser });
  if (why) throw new Error(why);
  const k = engineOf(P);
  if (k === "insn") return runInsn(capsule, env, opts);
  if (k === "smp") return runSmp(capsule, env, opts);
  return runClock1(capsule, env, opts);
}
async function runClock1(capsule, env, { onChunk, stopAt, tmo = 300000 } = {}) {
  const P = capsule.params;
  const S = installClock(P);
  S.seed(capsule.seed);
  const realNow = S.realNow, t0 = realNow();
  let out = ""; const chunks = []; const dec = new TextDecoder();
  // Same createKernel options as lib/engine.mjs (reference semantics): initrd, cmdline, memory, JIT on. In the
  // browser the kernel bytes are handed over as a URL (a precompiled module would shift the clock reads).
  const vm = await env.createKernel({ ...(env.kernel ? { kernel: env.kernel } : {}), initrd: env.initrd, cmdline: cmdlineOf(capsule), memoryMiB: P.mem ?? 256, jit: true, ...(env.browser ? { memoryFallbackMiB: [] } : {}) });
  const tBoot = realNow();
  let firstOut = null, stopped = false, done = false; const vAt = [0];
  const why = await new Promise((res) => {
    const tm = S.rst(() => res("timeout"), tmo);
    // the virtual time every 256 clock reads (n -> V for timeline marks given as clock reads, e.g. explain's jumps)
    S.onRead = () => {
      if ((S.n & 255) === 0) vAt.push(+S.V.toFixed(3));
      if (stopAt?.reads && S.n >= stopAt.reads && !stopped) { stopped = true; S.onRead = null; clearTimeout(tm); res("stop"); }
    };
    vm.onOutput((b) => {
      if (stopped) return;
      const t = dec.decode(b, { stream: true }); if (!t) return;
      if (done) { out += t; return; } // after KA_DONE: completes the status line, not part of the timeline
      if (firstOut === null) firstOut = realNow();
      out += t; chunks.push([S.n, +S.V.toFixed(3), t]); onChunk?.(t, S.n, S.V);
      if (out.includes("KA_DONE")) { done = true; clearTimeout(tm); res("done"); }
    });
  });
  S.onRead = null;
  const reads = S.n, vms = S.V, tEnd = realNow();
  // as lib/engine.mjs: let the guest finish (the rest of the KA_DONE line, the power-down) before stopping it
  if (why === "done") { const ex = vm.exited ?? vm.kernel?.exited; if (ex) await Promise.race([ex, new Promise((r) => S.rst(r, 3000))]); }
  stopped = true;
  try { await vm.stop?.(); } catch {}
  if (globalThis.__unkernelReap) { try { globalThis.__unkernelReap(vm.kernel); } catch {} }
  const status = why === "stop" ? "STOPPED" : verdictOf(out);
  return { out, chunks, vAt, status, hash: why === "stop" ? null : await hash12(out), sig: signatureOf(out), reads, vms: +vms.toFixed(3), why,
    ms: { boot: +(tBoot - t0).toFixed(0), firstOut: firstOut === null ? null : +(firstOut - t0).toFixed(0), total: +(tEnd - t0).toFixed(0) } };
}

// ---------------------------------------------------------------- which engine, and can this side run it
const INSN = { explore: "explore", faithful: "faithful", "exhumo-clock-2": null };
/** "clock1" | "insn" | "smp" | "park" */
export function engineOf(p) {
  if (p.smp) return "smp";
  const c = p.clock || "exhumo-clock-1";
  if (c === "exhumo-clock-1") return "clock1";
  if (c === "exhumo-park-1") return "park";
  if (c in INSN) return "insn";
  return "unknown";
}
/** null when this code can replay the run, else the reason (shown by the viewer, printed by exhumo share) */
export function browserSupport(p, { node = false } = {}) {
  const k = engineOf(p);
  if (k === "unknown") return `this capsule uses the clock ${p.clock}, which this viewer does not know (a newer exhumo made it)`;
  if (k === "park") return "exhumo-park-1 capsules replay in Node only for now (exhumo capsule verify); the page shows the reporter's recording";
  if (p.sick) return "this capsule runs on a sick-CI machine (--sick): it replays in Node only for now (exhumo capsule verify); the page shows the reporter's recording";
  if ((p.mode || "boot") !== "boot" || p.at) return `this capsule forks from a snapshot taken at ${p.at || "a trigger"} (fork mode): it replays in Node only for now (exhumo capsule verify); the page shows the reporter's recording`;
  return null;
}

// ---------------------------------------------------------------- exhumo-clock-2 profiles (explore, faithful), --pp
// The seeded state of lib/engine.mjs for the insn clock: one xorshift32 (rj) shared by the clock (CPU speed draw,
// chaos, --pp) and one xorshift64 for the guest's entropy; both seeded from the seed at the start of the run.
const IN = { s: 1n, j: 1, clk: null, C: null, realNow: null, rst: null };
const rjI = () => { let j = IN.j; j ^= j << 13; j >>>= 0; j ^= j >>> 17; j ^= j << 5; j >>>= 0; IN.j = j; return j / 4294967296; };
/** schedule parameters -> the engine config of lib/engine.mjs (lib/hunt.mjs engineConfig + clock2.applyProfile) */
export function insnConfig(p, applyProfile) {
  const { clock, ...rest } = p;
  return applyProfile({ ...rest, profile: INSN[clock] ?? clock });
}
/**
 * Install the clock of these parameters on globalThis, before the engine module loads (as lib/engine.mjs does).
 * clock-1: installClock (sync, as before). insn: lib/clock2.mjs. smp: lib/smp/core.mjs (its module side effects:
 * the seeded entropy and the Suspending tap must be in place before the SDK builds its imports).
 */
export async function installFor(p, { lib = new URL("../lib/", import.meta.url) } = {}) {
  const k = engineOf(p);
  if (k === "clock1") return installClock(p);
  if (k === "smp") { await import(new URL("smp/core.mjs", lib).href); return null; }
  if (k !== "insn") throw new Error(browserSupport(p) || `no engine for ${p.clock}`);
  if (IN.clk) return IN.clk;
  const C2 = await import(new URL("clock2.mjs", lib).href);
  IN.C = insnConfig(p, C2.applyProfile);
  const g = globalThis;
  IN.realNow = g.performance.now.bind(g.performance); IN.rst = g.setTimeout.bind(g); // the host's own clock and timers
  g.crypto.getRandomValues = (a) => { const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength); let s = IN.s; for (let i = 0; i < u.length; i++) { s ^= (s << 13n) & M64; s ^= s >> 7n; s ^= (s << 17n) & M64; u[i] = Number(s & 255n); } IN.s = s; return a; };
  IN.clk = C2.installInsnClock(IN.C, rjI);
  return IN.clk;
}

async function runInsn(capsule, env, { onChunk, stopAt, tmo = 300000 } = {}) {
  const P = capsule.params, clk = IN.clk;
  if (!clk) throw new Error("internal: installFor(params) was not called before the engine loaded");
  const seed = capsule.seed; const rst = IN.rst;
  // lib/engine.mjs startSeed(seed, null, chaos): reseed both generators, then the clock draws its CPU speed
  IN.s = BigInt(seed) * 0x9e3779b97f4a7c15n & M64 || 1n; IN.j = (seed * 2654435761) >>> 0 || 1;
  clk.reset(null, false); clk.setChaos(+(IN.C.chaos ?? 0));
  const realNow = IN.realNow, t0 = realNow();
  let out = ""; const chunks = []; const dec = new TextDecoder();
  // lib/engine.mjs runKernel: a pre-compiled kernel module (the insn clock ignores host-side reads, so the compile
  // does not move the run), JIT on, the same initrd, command line and memory
  const kernel = env.kernelModule || env.kernel;
  const vm = await env.createKernel({ ...(kernel ? { kernel } : {}), initrd: env.initrd, cmdline: cmdlineOf(capsule), memoryMiB: P.mem ?? 256, jit: P.jit !== false, ...(env.browser ? { memoryFallbackMiB: [] } : {}) });
  clk.attach(vm);
  const tBoot = realNow();
  let firstOut = null, stopped = false, done = false; const vAt = [0];
  const reads = () => clk.info().reads;
  const why = await new Promise((res) => {
    const tm = rst(() => res("timeout"), tmo);
    clk.st.onClock = () => {
      const n = reads();
      if ((n & 255) === 0) vAt.push(+clk.now().toFixed(3));
      if (stopAt?.reads && n >= stopAt.reads && !stopped) { stopped = true; clk.st.onClock = null; clearTimeout(tm); res("stop"); }
    };
    vm.onOutput((b) => {
      if (stopped) return;
      const t = dec.decode(b, { stream: true }); if (!t) return;
      if (done) { out += t; return; }
      if (firstOut === null) firstOut = realNow();
      const n = reads(), V = clk.now();
      out += t; chunks.push([n, +V.toFixed(3), t]); onChunk?.(t, n, V);
      if (out.includes("KA_DONE")) { done = true; clearTimeout(tm); res("done"); }
    });
  });
  clk.st.onClock = null;
  const nr = reads(), vms = clk.now(), tEnd = realNow();
  if (why === "done") { const ex = vm.exited ?? vm.kernel?.exited; if (ex) await Promise.race([ex, new Promise((r) => rst(r, 3000))]); }
  stopped = true;
  try { await vm.stop?.(); } catch {}
  if (globalThis.__unkernelReap) { try { globalThis.__unkernelReap(vm.kernel); } catch {} }
  clk.detach();
  const status = why === "stop" ? "STOPPED" : verdictOf(out);
  return { out, chunks, vAt, status, hash: why === "stop" ? null : await hash12(out), sig: signatureOf(out), reads: nr, vms: +vms.toFixed(3), why, engine: "insn",
    ms: { boot: +(tBoot - t0).toFixed(0), firstOut: firstOut === null ? null : +(firstOut - t0).toFixed(0), total: +(tEnd - t0).toFixed(0) } };
}

// ---------------------------------------------------------------- exhumo-smp-1 (--smp N)
/** the SMP kernel command line of lib/smp-engine.mjs: GOMAXPROCS follows the vCPU count unless kenv sets it */
export const smpCmdline = (c) => { const p = c.params; const gomax = /(^|\s)GOMAXPROCS=/.test(p.kenv || "") ? "" : `GOMAXPROCS=${p.smp.cpus}`; return `console=hvc0 rdinit=/init quiet ${`${p.kenv || ""} ${gomax}`} -- /prog ${(c.args || []).join(" ")}`; };
async function runSmp(capsule, env, { onChunk, stopAt, tmo = 300000 } = {}) {
  const P = capsule.params, smp = P.smp;
  if (!env.bootSmp) throw new Error("internal: no SMP boot for this platform");
  const realNow = env.realNow || (() => performance.now()), t0 = realNow();
  let onDl = null;
  // lib/smp-engine.mjs: the same boot options, the same deadline watchdog, the same end of run
  const { vm, S } = await env.bootSmp({ seed: capsule.seed, ...smp, initrd: env.initrd, cmdline: smpCmdline(capsule), memoryMiB: P.mem ?? 256, deadline: performance.now() + tmo, onDeadline: () => onDl?.() });
  const tBoot = realNow();
  let out = "", firstOut = null, stopped = false, done = false; const chunks = [], vAt = [0]; const dec = new TextDecoder();
  // observe the clock reads (S.now is the only place they are counted): reading S.st.reads and S.G changes nothing
  const now0 = S.now.bind(S); let res0 = null;
  S.now = (c) => { const v = now0(c); const n = S.st.reads; if ((n & 255) === 0) vAt.push(+S.G.toFixed(3)); if (stopAt?.reads && n >= stopAt.reads && !stopped) { stopped = true; S.dead = true; res0?.("stop"); } return v; };
  const why = await new Promise((res) => {
    res0 = res;
    const tm = setTimeout(() => res("timeout"), tmo); onDl = () => { clearTimeout(tm); res("timeout"); };
    vm.onOutput((b) => {
      if (stopped) return;
      const t = dec.decode(b, { stream: true }); if (!t) return;
      if (done) { out += t; if (/KA_DONE status=\d+\r?\n/.test(out)) { clearTimeout(tm); res("done"); } return; }
      if (firstOut === null) firstOut = realNow();
      out += t; chunks.push([S.st.reads, +S.G.toFixed(3), t]); onChunk?.(t, S.st.reads, S.G);
      if (out.includes("KA_DONE")) done = true;
      if (/KA_DONE status=\d+\r?\n/.test(out)) { clearTimeout(tm); res("done"); }
    });
  });
  stopped = true;
  const nr = S.st.reads, vms = S.G, tEnd = realNow();
  try { await vm.stop?.(); } catch {}
  if (globalThis.__unkernelReap) { try { globalThis.__unkernelReap(vm.kernel); } catch {} }
  const status = why === "stop" ? "STOPPED" : verdictOf(out);
  return { out, chunks, vAt, status, hash: why === "stop" ? null : await hash12(out), sig: signatureOf(out), reads: nr, vms: +vms.toFixed(3), why, engine: "smp",
    smpStats: { switches: S.st.switches, slices: S.st.slices, forced: S.st.forced },
    ms: { boot: +(tBoot - t0).toFixed(0), firstOut: firstOut === null ? null : +(firstOut - t0).toFixed(0), total: +(tEnd - t0).toFixed(0) } };
}
