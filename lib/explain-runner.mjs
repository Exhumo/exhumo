// explain-runner.mjs: the exhumo engine's clock model (same RNG streams, same hashes as lib/engine.mjs in boot mode) plus
//   (a) recording of the jump events of a run (index of the clock read where a CHAOS jump happened),
//   (b) replay with an explicit jump list (a jump happens exactly at the given read indices; the RNG
//       draw that decides a jump is still made, so every other random value is identical),
//   (c) a locator: at chosen clock reads, read the guest's current task, its user registers and a
//       frame-pointer unwind of its user stack straight from the kernel's memory (no guest-visible effect),
//   (d) a trace: at every clock read in a window, (task id, user pc) -> who runs where, for interleaving diffs.
// Library: const p = makePool(initrd, progArgs, params, { workers }); await p.run({ seed, jumps?, locate?, trace?, early?, nocache? })
// Speed (explain in CI): the pool runs up to `workers` guests at once (one per child process), every child keeps the compiled
// kernel Module (and V8's optimized code for it) across runs and lives for RECYCLE runs, and a run can stop as soon as its
// failure signature is decided (job.early). Neither changes a run: the cached Module path makes the same clock reads as a
// fresh compile (see KCACHE below), and explain checks that with the replay of the recorded run.
// Parameters reach the worker as EXHUMO_X_* environment variables (set by makePool, never by the user).
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import * as Engine from "../engine/index.mjs"; // the engine layer (docs/engine-interface.md)

const realNow = performance.now.bind(performance); const rst = globalThis.setTimeout;
const M = (1n << 64n) - 1n;
let V = 0, s = 1n, j = 1, n = 0;
const X = (k, d) => (process.env[`EXHUMO_X_${k}`] ?? d);
const STEP = +X("STEP", 0.02), JIT = +X("JITTER", 1);
const CHAOS = +X("CHAOS", 0), JUMP = +X("JUMP", 4);
const rj = () => { j ^= j << 13; j >>>= 0; j ^= j >>> 17; j ^= j << 5; j >>>= 0; return j / 4294967296; };

// ---- guest introspection (kernel memory read from the host; nothing is written) ----
let inst = null, MEM = null;
const findMem = (imp) => { for (const m of Object.values(imp || {})) for (const v of Object.values(m || {})) if (v instanceof WebAssembly.Memory) return v; };
const oi = WebAssembly.instantiate;
WebAssembly.instantiate = async function (...a) { const r = await oi.apply(this, a); const i = r.instance || r; if (i.exports?.current && i.exports?.kw_user_addr) { inst = i; MEM = findMem(a[1]); } return r; };
const GOL = X("GOLAYOUT") ? Object.fromEntries(X("GOLAYOUT").split(',').map((kv) => [kv.split('=')[0], BigInt(kv.split('=')[1])])) : null;
const COMM = 1448, STACK = 0x20, REGS = 0x3cb0; // task_struct.comm, task_struct.stack, pt_regs at stack top (user_pt_regs: x0..x30, sp, pc, pstate)
function guestState(deep) {
  if (!inst || !MEM) return null;
  const e = inst.exports, dv = new DataView(MEM.buffer), u8 = new Uint8Array(MEM.buffer);
  const task = Number(e.current.value);
  let comm = ""; for (let i = 0; i < 16 && u8[task + COMM + i]; i++) comm += String.fromCharCode(u8[task + COMM + i]);
  let tid = -1, tgid = -1; try { tid = e.__task_pid_nr_ns(BigInt(task), 0, 0n); tgid = e.__task_pid_nr_ns(BigInt(task), 1, 0n); } catch {}
  const st = { task, comm, tid, tgid };
  const stk = Number(dv.getBigUint64(task + STACK, true)); if (!stk) return st;
  const r = stk + REGS; const reg = (k) => dv.getBigUint64(r + 8 * k, true);
  st.pc = reg(32); st.lr = reg(30); st.sp = reg(31); st.fp = reg(29); st.pstate = reg(33); st.g = '0x' + reg(28).toString(16); // x28 = current goroutine (g) in Go programs
  if (st.pc === 0n || st.pc >= 0x0001000000000000n) { for (const k of ["pc", "lr", "sp", "fp", "pstate"]) delete st[k]; return st; } // kernel thread: no user regs
  if (deep) {
    const rd = (a) => { try { const w = Number(e.kw_user_addr(a, 8n, 0)); return w ? new DataView(MEM.buffer).getBigUint64(w, true) : null; } catch { return null; } };
    const unwind = (pc, lr, fp) => { const fr = [pc, lr]; for (let k = 0; k < 40 && fp && fp < 0x0001000000000000n; k++) { const ra = rd(fp + 8n), nfp = rd(fp); if (!ra) break; fr.push(ra); if (!nfp || nfp <= fp) break; fp = nfp; } return fr.map((x) => "0x" + x.toString(16)); };
    st.frames = unwind(st.pc, st.lr, st.fp);
    if (GOL) { // Go: which goroutine is current on this M (g.m.curg), and where it stands when we are on g0 (curg.sched)
      const g = reg(28), m = g ? rd(g + GOL.m) : null, curg = m ? rd(m + GOL.curg) : null;
      if (curg) {
        st.goid = Number(rd(curg + GOL.goid) || 0n);
        if (curg !== g) { const sb = curg + GOL.sched; const pc = rd(sb + 8n), lr = rd(sb + 40n), bp = rd(sb + 48n); if (pc) st.gframes = unwind(pc, lr || 0n, bp || 0n); }
      }
    }
  }
  st.pc = "0x" + st.pc.toString(16); st.lr = "0x" + st.lr.toString(16); st.sp = "0x" + st.sp.toString(16); delete st.fp; delete st.pstate;
  return st;
}
function why() { // which kernel path read the clock (wasm frame names)
  const f = (new Error().stack || "").split("\n").map((l) => (l.match(/vmlinux[^.]*\.([A-Za-z0-9_$.]+) \(wasm/) || [])[1]).filter(Boolean);
  return f.slice(0, 6).join("<");
}

// ---- run state ----
let replay = null, recorded = [], locateSet = null, locs = [], trace = null, traceLog = [], outRef = { s: "" };
// the locator and the trace, after a clock read with index rn (jump: this read jumped; v: the clock after it)
const observe = (rn, jump, v) => {
  if (locateSet && locateSet.has(rn)) locs.push({ read: rn, jump, V: +v.toFixed(3), outPos: outRef.s.length, outLines: outRef.s.split("\n").length - 1, why: why(), ...guestState(true) });
  if (trace && rn >= trace.from && rn <= trace.to) { const g = guestState(trace.deep); if (g) traceLog.push([rn, g.tid, g.pc || "-", jump ? 1 : 0, g.frames, g.g, g.goid || 0, g.gframes, /__wasm_sys_/.test(new Error().stack) ? "s" : "k"]); }
};
// exhumo-park-1 (EXHUMO_X_PARK = park every K reads): lib/park.mjs is the clock; runs can start from a park point of
// the recorded run (job.from) and the recorded run can keep its park points (job.capture): same runs as from boot.
const PARK = +X("PARK", 0), ZEROFREE = X("ZEROFREE", "1") === "1";
const PK = PARK ? await import("./park.mjs") : null;
const S = PARK ? PK.installParkClock({ step: STEP, jitter: JIT, jump: JUMP }) : null;
if (S) S.onRead = () => { if (S.chaos) observe(S.n, S.lastJump, S.V); };
else {
  performance.now = () => {
    // same floating-point expression as lib/engine.mjs: V += step + (jump ? JUMP : 0)
    const st = STEP * (1 + JIT * rj());
    let jump = false;
    if (CHAOS) { const r = rj(); n++; jump = replay ? replay.has(n) : r < CHAOS; }
    V += st + (jump ? JUMP : 0);
    if (CHAOS) {
      if (jump) recorded.push(n);
      observe(n, jump, V);
    }
    return V;
  };
  Date.now = () => 1796000000000 + Math.floor(V);
  crypto.getRandomValues = (a) => { const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength); for (let i = 0; i < u.length; i++) { s ^= (s << 13n) & M; s ^= s >> 7n; s ^= (s << 17n) & M; u[i] = Number(s & 255n); } return a; };
  globalThis.setTimeout = (fn, ms = 0, ...a) => { if (ms > 0 && ms <= 1000) { V += ms; ms = 0; } return rst(fn, ms, ...a); };
}
const UK = await Engine.loadSdk(); const { createKernel } = UK;
// park points kept by the recorded run: <dir>/park-<k>.gz (+ .json); the last few decoded ones stay in memory
const parkCache = new Map();
function loadPark(f) {
  const key = `${f.dir}/${f.k}`; if (parkCache.has(key)) return parkCache.get(key);
  const meta = JSON.parse(readFileSync(`${f.dir}/park-${f.k}.json`, "utf8"));
  const v = PK.decodePark(UK, readFileSync(`${f.dir}/park-${f.k}.gz`), meta);
  parkCache.set(key, v); while (parkCache.size > 2) parkCache.delete(parkCache.keys().next().value);
  return v;
}
// KCACHE=1: compile the kernel once per process and hand the Module to createKernel. createKernel then skips the one
// performance.now() it makes to time the compile, so the runner makes that read itself (same draw, same read index):
// the guest sees the same clock and the run gives the same hash (checked by explain: replay vs the uncached record).
const KCACHE = X("KCACHE", "0") === "1"; let KMOD = null;
const kernelModule = async () => (KMOD ??= await UK.loadKernelModule(Engine.kernelWasmBytes()));

export async function makeRunner(initrdPath, progArgs) {
  const initrd = readFileSync(initrdPath);
  const cmd = `console=hvc0 rdinit=/init quiet ${X("KENV", "")} -- /prog ${progArgs.join(" ")}`;
  let runs = 0;
  async function run(job) {
    runs++;
    return PARK ? runPark(job) : runStep(job);
  }
  async function runStep({ seed, jumps = null, locate = null, trace: tr = null, timeoutMs = 300000, early = null, nocache = false }) {
    const km = KCACHE && !nocache ? await kernelModule() : null; // compiled before the clock is reset: no read of this run
    V = 0; s = BigInt(seed) * 0x9e3779b97f4a7c15n & M || 1n; j = (seed * 2654435761) >>> 0 || 1; n = 0;
    replay = jumps ? new Set(jumps) : null; recorded = []; locateSet = locate ? new Set(locate) : null; locs = []; trace = tr; traceLog = []; inst = null; MEM = null;
    const t0 = realNow(); outRef.s = "";
    if (km) performance.now(); // the compile-time read that createKernel makes only when it compiles (see KCACHE)
    const vm = await createKernel({ initrd, cmdline: cmd, memoryMiB: +X("MEM", 256), ...(km ? { kernel: km } : {}) });
    const dec = new TextDecoder();
    // early: { re, exact, line, fatal }: the first output line matching the signature regex decides the signature (explain's
    // sigOf takes the first match). A different line: this run cannot have the target signature, stop. The same line and
    // `fatal` (a Go panic / fatal error: the process is dying): it fails the same way, stop. Otherwise run to the end.
    let stopped = null; const E = early ? { re: new RegExp(early.re), pos: 0, done: false } : null;
    const nrm = (l) => early.exact ? l.trim() : l.replace(/0x[0-9a-f]+/g, "0x#").replace(/\d+/g, "#").trim();
    const decide = (res) => {
      const s = outRef.s, end = s.lastIndexOf("\n"); if (end < E.pos) return;
      const chunk = s.slice(E.pos, end); E.pos = end + 1;
      for (const l of chunk.split(/\r?\n/)) {
        if (!l || /^\[|KA_DONE/.test(l)) continue; const m = l.match(E.re); if (!m) continue;
        E.done = true; const same = nrm(m[0]) === early.line;
        if (!same) { stopped = "other"; res(); } else if (early.fatal) { stopped = "same"; res(); }
        return;
      }
    };
    await new Promise((res) => { vm.onOutput((b) => { outRef.s += dec.decode(b, { stream: true }); if (outRef.s.includes("KA_DONE")) res(); else if (E && !E.done) decide(res); }); rst(res, timeoutMs); });
    // let the guest finish its power-down first: "KA_DONE" and "status=N" can arrive in different output chunks
    const ex = vm.exited ?? vm.kernel?.exited; if (ex && !stopped) await Promise.race([ex, new Promise((r) => rst(r, 3000))]);
    const out = outRef.s;
    const lines = out.split(/\r?\n/).filter((l) => l && !/^\[|KA_DONE/.test(l));
    const done = out.includes("KA_DONE"); const fail = !done || /(^|[^A-Za-z])BUG\b|status=[1-9]/.test(out);
    const hash = createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 12);
    const res = { seed, status: stopped ? "FAIL" : !done ? "TOUT" : fail ? "FAIL" : "ok", fail: stopped ? true : fail, partial: !!stopped, stopped, hash, secs: +((realNow() - t0) / 1000).toFixed(1), reads: n, jumps: recorded.slice(), last: lines.slice(-1)[0] || "", lines, locs: locs.slice(), trace: traceLog.slice() };
    replay = null; locateSet = null; trace = null;
    try { await vm.stop?.(); } catch {}
    if (globalThis.__unkernelReap) { globalThis.__unkernelReap(vm.kernel); for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); }
    return res;
  }
  // the early-stop rule of runStep, on a park-clock run (out = everything printed so far, the restored prefix included)
  const earlyDecider = (early) => {
    if (!early) return null;
    const E = { re: new RegExp(early.re), pos: 0, done: false, stopped: null };
    const nrm = (l) => early.exact ? l.trim() : l.replace(/0x[0-9a-f]+/g, "0x#").replace(/\d+/g, "#").trim();
    E.decide = (s, stop) => {
      if (E.done) return; const end = s.lastIndexOf("\n"); if (end < E.pos) return;
      const chunk = s.slice(E.pos, end); E.pos = end + 1;
      for (const l of chunk.split(/\r?\n/)) {
        if (!l || /^\[|KA_DONE/.test(l)) continue; const m = l.match(E.re); if (!m) continue;
        E.done = true; const same = nrm(m[0]) === early.line;
        if (!same) { E.stopped = "other"; stop("other"); } else if (early.fatal) { E.stopped = "same"; stop("same"); }
        return;
      }
    };
    return E;
  };
  async function runPark({ seed, jumps = null, locate = null, trace: tr = null, timeoutMs = 300000, early = null, nocache = false, from = null, capture = null }) {
    const km = KCACHE && !nocache && !from ? await PK.parkKernelModule(UK, S) : null;
    const F = from ? loadPark(from) : null;
    if (!F) S.seed(seed);
    S.chaos = CHAOS; S.replay = jumps ? new Set(jumps) : null;
    locateSet = locate ? new Set(locate) : null; locs = []; trace = tr; traceLog = []; inst = null; MEM = null;
    const t0 = realNow(); outRef.s = F ? F.prefix : "";
    const points = []; const E = earlyDecider(early);
    if (capture) mkdirSync(capture, { recursive: true });
    const r = await PK.parkRun({ U: UK, S, initrd, cmdline: cmd, mem: +X("MEM", 256), every: PARK, zeroFree: ZEROFREE, tmo: timeoutMs, from: F, bootKernel: km,
      want: capture ? () => true : null,
      onPark: (k, st) => points.push({ k, n: st.n, V: +st.V.toFixed(3) }),
      onCapture: (k, snap, st, prefix) => { const h = S.hostFree; S.hostFree = true; try { const e = PK.encodePark(UK, snap, st, prefix, S.jumps, 1); writeFileSync(`${capture}/park-${k}.gz`, e.gz); writeFileSync(`${capture}/park-${k}.json`, JSON.stringify(e.meta)); } finally { S.hostFree = h; } },
      onData: (o, stop) => { outRef.s = (F ? F.prefix : "") + o; if (E) E.decide(outRef.s, stop); } });
    const out = r.out; const stopped = E?.stopped || null;
    const lines = out.split(/\r?\n/).filter((l) => l && !/^\[|KA_DONE/.test(l));
    const done = out.includes("KA_DONE"); const fail = !done || /(^|[^A-Za-z])BUG\b|status=[1-9]/.test(out);
    const hash = createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 12);
    const res = { seed, status: stopped ? "FAIL" : !done ? "TOUT" : fail ? "FAIL" : "ok", fail: stopped ? true : fail, partial: !!stopped, stopped, hash, secs: +((realNow() - t0) / 1000).toFixed(1), reads: S.n, jumps: S.jumps.slice(), last: lines.slice(-1)[0] || "", lines, locs: locs.slice(), trace: traceLog.slice(), points, from: F ? from.k : null, cpu: r.cpu };
    S.replay = null; locateSet = null; trace = null;
    return res;
  }
  return { run, get runs() { return runs; } };
}

if (process.argv[2] === "--worker") { // child mode: jobs over IPC, process exits after a few runs (the kernel's memory is not returned)
  const R = await makeRunner(process.argv[3], JSON.parse(process.argv[4]));
  let left = +X("RECYCLE", 6);
  process.on("message", async (job) => { const r = await R.run(job); const last = --left <= 0; r.last_ = last; process.send(r, () => { if (last) process.exit(0); }); });
  process.send({ ready: true });
}

// Parent side: same interface as makeRunner, but every run goes to a recycled child process.
// `workers` slots (at most that many guests at once); jobs beyond that wait in order. Each slot has its own child process.
export function makePool(initrdPath, progArgs, params = {}, { workers = 1 } = {}) {
  const xenv = { ...process.env }; for (const k of Object.keys(xenv)) if (k.startsWith("EXHUMO_X_")) delete xenv[k];
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) xenv[`EXHUMO_X_${k}`] = String(v);
  const W = Math.max(1, workers | 0); const slots = Array.from({ length: W }, () => ({ child: null, busy: false }));
  const waiting = []; let runs = 0, closed = false;
  const spawn = async (sl) => {
    const { fork } = await import("node:child_process");
    const c = sl.child = fork(fileURLToPath(import.meta.url), ["--worker", initrdPath, JSON.stringify(progArgs)], { stdio: ["ignore", "ignore", "inherit", "ipc"], execArgv: process.execArgv, env: xenv });
    c.on("exit", () => { if (sl.child === c) sl.child = null; }); c.on("error", () => { if (sl.child === c) sl.child = null; });
    await new Promise((res) => c.once("message", res));
  };
  const acquire = () => { const sl = slots.find((x) => !x.busy); if (sl) { sl.busy = true; return Promise.resolve(sl); } return new Promise((res) => waiting.push(res)); };
  const release = (sl) => { const w = waiting.shift(); if (w) w(sl); else sl.busy = false; };
  async function run(job) {
    runs++; const sl = await acquire();
    try {
      for (let attempt = 0; ; attempt++) {
        if (!sl.child) await spawn(sl);
        const c = sl.child;
        const r = await new Promise((res) => { const onM = (m) => { c.off("exit", onE); res(m); }; const onE = () => { c.off("message", onM); res(null); }; c.once("message", onM); c.once("exit", onE); c.send(job); });
        if (r) { if (r.last_ && sl.child === c) sl.child = null; return r; }
        if (attempt > 2 || closed) throw new Error("worker died");
      }
    } finally { release(sl); }
  }
  return { run, workers: W, get runs() { return runs; }, close() { // wait for the children to exit (their CPU time then counts for the parent, and nothing is left behind)
    closed = true; return Promise.all(slots.map((sl) => { const c = sl.child; if (!c || c.exitCode !== null) return null; const p = new Promise((r) => { c.once("exit", r); rst(r, 5000); }); c.kill(); return p; }));
  } };
}
