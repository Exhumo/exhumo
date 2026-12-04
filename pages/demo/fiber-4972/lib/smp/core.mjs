// core.mjs (lib/smp): the platform-neutral part of deterministic SMP for exhumo (--smp, clock exhumo-smp-1). All vCPUs of the SMP unkernel run on ONE host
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
// This file has no Node.js import: detsmp.mjs runs it in Node (exhumo --smp), viewer/smp-web.js in a browser worker.
import { thunkModule } from "../../engine/smp/thunks.mjs"; // engine side (docs/engine-interface.md); no import of its own

export const OrigSuspending = WebAssembly.Suspending;
// the SDK builds its Suspending imports after this module loaded: remember each one's function (wrapWasi calls it)
if (OrigSuspending && !OrigSuspending.__exhumoTap) { WebAssembly.Suspending = function (f) { const s = new OrigSuspending(f); s.__fn = f; return s; }; WebAssembly.Suspending.__exhumoTap = true; }

const M64 = (1n << 64n) - 1n;
let rs = 1n; // seeded guest entropy (random_get on every CPU goes through crypto.getRandomValues)
crypto.getRandomValues = (a) => { const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength); for (let i = 0; i < u.length; i++) { rs ^= (rs << 13n) & M64; rs ^= rs >> 7n; rs ^= (rs << 17n) & M64; u[i] = Number(rs & 255n); } return a; };

/** seed the guest entropy stream (every CPU's random_get) */
export const seedEntropy = (seed) => { rs = BigInt(seed) * 0x9e3779b97f4a7c15n & M64 || 1n; };

export class Sched {
  constructor(o) {
    this.nsi = o.nsi ?? 0.092; this.nsk = o.nsk ?? 0; this.eps = o.eps ?? 0.00005; this.qmin = o.qmin ?? 2000; this.qmax = o.qmax ?? 20000;
    this.spinLimit = o.spinLimit ?? 200000; this.relaxLimit = o.relaxLimit ?? 64; this.relaxNs = o.relaxNs ?? 20;
    this.j = (o.seed * 2654435761) >>> 0 || 1; this.cpus = []; this.cur = null; this.G = 0;
    this.st = { switches: 0, blocks: 0, timeouts: 0, notifies: 0, wakes: 0, forced: 0, stalls: 0, slices: 0, reads: 0 };
    this.trace = o.trace ? [] : null;
    this.hostT = 0; // virtual time of the last released host completion (a CPU woken by it starts no earlier)
    this.host = o.hostvt === false ? null : new HostVT(this, o);
    // real-time watchdog: the run is one microtask chain, so a host timer cannot fire while the guest runs. Past
    // o.deadline (performance.now() ms) every vCPU parks for good and o.onDeadline() is called once.
    this.deadline = o.deadline ?? 0; this.onDeadline = o.onDeadline ?? null; this.wd = 0; this.dead = false;
  }
  overdue() {
    if (this.dead) return true;
    if (!this.deadline || (++this.wd & 1023)) return false;
    if (performance.now() < this.deadline) return false;
    this.dead = true; try { this.onDeadline?.(); } catch {} return true;
  }
  rnd() { let j = this.j; j ^= j << 13; j >>>= 0; j ^= j >>> 17; j ^= j << 5; j >>>= 0; this.j = j; return j / 4294967296; }
  q() { return BigInt(this.qmin + Math.floor(this.rnd() * (this.qmax - this.qmin + 1))); }
  add(id, ex, mem) {
    const c = { id, T: this.cur ? this.cur.T : 0, lastIc: 0, s: id === 0 ? "run" : "new", res: null, wake: null, start: null, ex, mem,
      kwcA: Number(ex.kw_cpus.value) + 8 * id, slice: ex.__smp_slice, reads: 0, spins: 0, wv: 0, sliceIc: 0, relaxN: 0, kc: ex.__smp_kcount, lastKc: ex.__smp_kcount ? Number(ex.__smp_kcount.value) : 0 };
    c.slice.value = this.q();
    this.cpus[id] = c; if (id === 0) this.cur = c;
    return c;
  }
  i32(c) { return new Int32Array(c.mem.buffer); }
  icount(c) { const dv = new DataView(c.mem.buffer); const p = dv.getUint32(c.kwcA, true); return p ? Number(dv.getBigUint64(p + 32, true)) : 0; }
  budget(c) { const dv = new DataView(c.mem.buffer); const p = dv.getUint32(c.kwcA, true); return p ? dv.getBigUint64(p + 24, true) : -1n; }
  sync(c) { const ic = this.icount(c); if (ic > c.lastIc) c.T += (ic - c.lastIc) * this.nsi / 1e6; c.lastIc = ic;
    if (c.kc) { const k = Number(c.kc.value); c.T += (k - c.lastKc) * this.nsk / 1e6; c.lastKc = k; } }
  now(c) { this.sync(c); c.T += this.eps; this.st.reads++; const v = Math.max(this.G, c.T); this.G = v; return v; }
  // the CPU to run next: lowest T among runnable, or a blocked one whose wake time is lower; ties -> lowest id
  pick(exclude) {
    const cur = this.cur, i32 = this.i32(cur);
    let best = null, key = Infinity;
    for (const c of this.cpus) {
      if (!c || c === exclude) continue;
      let k;
      if (c.s === "blocked") {
        if (c.wake.addr >= 0 && Atomics.load(i32, c.wake.addr >> 2) !== c.wake.exp) { this.wakeUp(c, 0, Math.max(cur.T, this.hostT)); k = c.T; }
        else k = c.wake.until;
      } else k = c.T;
      if (k < key) { key = k; best = c; }
    }
    return best;
  }
  wakeUp(c, val, t) { c.s = "ready"; c.wv = val; c.T = Math.max(c.T, t); c.wake = null; this.st.wakes++; }
  // switch away from the current CPU (inside one of its Suspending imports). returns null to go on, or a promise.
  yieldFrom(c, state, opts = {}) {
    if (this.overdue()) return new Promise(() => {}); // parked for good (the host stops this kernel)
    const n = this.pick(opts.forced ? c : null);
    if (this.host?.pending()) {
      // the virtual time at which the next CPU would run (n is the minimum, c included unless forced)
      const key = n ? (n.s === "blocked" ? n.wake.until : n.T) : (state === "blocked" ? c.wake.until : c.T);
      if (this.host.nextDue() <= key) return this.host.serviceThenYield(c, state, opts);
    }
    if (!n || (n === c)) {
      if (state !== "blocked") return null;
      if (c.s === "ready") { c.s = "run"; return c.wv; } // its word changed while deciding (a host completion): go on
      if (!isFinite(c.wake.until)) throw new Error(`deadlock: every CPU waits forever (${this.cpus.map((x) => x.s).join(",")})`);
      c.T = Math.max(c.T, c.wake.until); c.s = "run"; c.wake = null; this.st.timeouts++; return 2; // nobody else: time jumps to its timeout
    }
    if (n.s === "blocked") { // nothing runnable is earlier than its timeout
      if (!isFinite(n.wake.until)) { this.st.stalls++; if (state !== "blocked" && !opts.forced) return null; throw new Error(`deadlock: every CPU waits forever (${this.cpus.map((x) => x.s).join(",")})`); }
      n.T = Math.max(n.T, n.wake.until); this.st.timeouts++; this.wakeUp(n, 2, n.T);
    }
    if (state !== "blocked") c.s = "ready";
    this.st.switches++;
    if (this.trace && this.trace.length < 200000) this.trace.push(`${c.id}>${n.id}@${c.T.toFixed(4)}`);
    const p = new Promise((r) => { c.res = r; });
    queueMicrotask(() => this.resume(n));
    return p;
  }
  resume(n) {
    n.relaxN = 0;
    this.cur = n; n.spins = 0;
    if (n.s === "new") { n.s = "run"; n.start(); return; }
    n.s = "run"; const r = n.res; n.res = null; r(n.wv);
  }
  // --- hooks -------------------------------------------------------------------------------------------------
  clockRead(c) { // returns null (no switch) or a promise; the time is written by the caller after it resolves
    if (this.overdue()) return new Promise(() => {});
    c.spins++;
    if (this.budget(c) === 0n) { this.sync(c); if (c.lastIc !== c.sliceIc) { c.sliceIc = c.lastIc; this.st.slices++; c.slice.value = this.q(); return this.yieldFrom(c, "ready"); } }
    if (c.spins > this.spinLimit) { this.st.forced++; c.spins = 0; return this.yieldFrom(c, "ready", { forced: true }); }
    return null;
  }
  wait(c, addr, exp, tns, kind) { // memory.atomic.wait32 semantics, virtual time; resolves 0 ok, 1 not-equal, 2 timed out
    const i32 = this.i32(c);
    if (addr >= 0 && Atomics.load(i32, addr >> 2) !== exp) return 1;
    this.sync(c); const t0 = Math.max(this.G, c.T);
    if (tns === 0) return 2;
    c.s = "blocked"; c.wake = { addr, exp, until: tns < 0 ? Infinity : t0 + tns / 1e6, kind }; this.st.blocks++;
    const p = this.yieldFrom(c, "blocked");
    return p;
  }
  relax(c) { // kw_cpu_relax(): a kernel spin step that may wait for another CPU with no clock read and no wait32
    this.st.relax = (this.st.relax || 0) + 1; c.T += this.relaxNs / 1e6;
    if (++c.relaxN < this.relaxLimit) return;
    c.relaxN = 0; this.st.forced++; this.sync(c);
    const y = this.yieldFrom(c, "ready", { forced: true });
    return y ? y.then(() => undefined) : undefined;
  }
  notify(c, addr) {
    this.st.notifies++; this.sync(c); let n = 0;
    for (const b of this.cpus) if (b && b !== c && b.s === "blocked" && b.wake.addr === addr) { this.wakeUp(b, 0, c.T); n++; }
    return n;
  }
}

// --- HostVT: host completions in virtual time ---------------------------------------------------------------------
export class HostVT {
  constructor(S, o) {
    this.S = S; this.ops = []; this.seq = 0; this.applying = 0; this.realWait = false;
    this.lat = o.blkLat ?? 0.05; this.latJ = o.blkLatJitter ?? 0.05; // ms: due = issue + lat + jitter * u (u seeded)
    this.j = ((o.seed ?? 1) * 2246822519) >>> 0 || 7; // its own RNG: the quantum stream (and the hashes of runs without async host ops) stay unchanged
    this.st = { ops: 0, released: 0, waited: 0, waitMs: 0, at: 0, external: 0 };
  }
  rnd() { let j = this.j; j ^= j << 13; j >>>= 0; j ^= j >>> 17; j ^= j << 5; j >>>= 0; this.j = j; return j / 4294967296; }
  pending() { return this.ops.length > 0; }
  nextDue() { return this.ops.length ? this.ops[0].due : Infinity; }
  push(op) { op.seq = this.seq++; this.ops.push(op); this.ops.sort((a, b) => a.due - b.due || a.seq - b.seq); }
  // the guest issued an async host op (promise p): returns the promise the SDK sees, released in virtual time
  op(kind, p) {
    const S = this.S, c = S.cur; S.sync(c);
    const op = { kind, due: Math.max(S.G, c.T) + this.lat + this.latJ * this.rnd(), ready: false };
    const q = new Promise((res, rej) => { op.res = res; op.rej = rej; });
    op.real = p.then((v) => { op.ready = true; op.v = v; }, (e) => { op.ready = true; op.e = e; });
    this.st.ops++; this.push(op); return q;
  }
  at(vms, fn) { this.push({ kind: "at", due: vms, ready: true, fn }); }
  // release every op due at the earliest due time (waiting for the real I/O if needed), then decide again
  async serviceThenYield(c, state, opts) {
    const due = this.ops[0].due;
    while (this.ops.length && this.ops[0].due <= due) {
      const op = this.ops.shift();
      if (!op.ready && op.real) { this.st.waited++; const t = performance.now(); this.realWait = true; await op.real; this.realWait = false; this.st.waitMs += performance.now() - t; }
      this.S.G = Math.max(this.S.G, op.due); this.S.hostT = Math.max(this.S.hostT, op.due);
      this.applying++;
      try {
        if (op.kind === "at") { this.st.at++; op.fn(); }
        else { this.st.released++; if (op.e) op.rej(op.e); else op.res(op.v); }
      } finally { this.applying--; }
      if (op.kind !== "at") { this.applying++; await settle(); this.applying--; } // let the SDK's completion chain run (status, reap list, IRQ)
    }
    return this.S.yieldFrom(c, state, opts);
  }
}
// a few microtask hops: the SDK's block completion is r.then(a, b).then(c); 4 hops are past c
const settle = async () => { for (let i = 0; i < 4; i++) await null; };

const SIG = { notify: { params: [0x7f, 0x7f], result: 0x7f }, wait32: { params: [0x7f, 0x7f, 0x7e], result: 0x7f }, relax: { params: [] } };
let SLOTS = null;
/** the hook slots of the rewritten module (wasmrw.mjs rewrite(...).slots) */
export const setSlots = (s) => { SLOTS = s; };

function fillHooks(S, c, inst) {
  const mod = thunkModule(SLOTS.map((s) => SIG[s.op]));
  const env = {};
  SLOTS.forEach((s, i) => {
    env["f" + i] = s.op === "notify" ? (addr, cnt) => S.notify(c, addr + s.off)
      : s.op === "relax" ? new OrigSuspending(() => S.relax(c))
      : new OrigSuspending((addr, exp, t) => S.wait(c, addr + s.off, exp, Number(t), "w32"));
  });
  const th = new WebAssembly.Instance(mod, { env });
  const tab = inst.exports.__smp_hooks;
  SLOTS.forEach((_, i) => tab.set(i, th.exports["t" + i]));
}
const writeNs = (mem, p, ms) => { const ns = Math.round(ms * 1e6); const dv = new DataView(mem.buffer); dv.setUint32(p, ns >>> 0, true); dv.setUint32(p + 4, Math.floor(ns / 4294967296), true); };
const EPOCH_NS = 1796000000000n * 1000000n;

function wrapWasi(S, getC, w, cpu) {
  const ct = w.clock_time_get, sy = w.sched_yield;
  const ctFn = ct.__fn ?? ct;
  w.clock_time_get = new OrigSuspending((id, prec, p) => {
    const c = getC();
    ctFn(id, prec, p); // SDK side effects (console poller on CPU 0); the value is overwritten
    if (id === 0) { const dv = new DataView(c.mem.buffer); dv.setBigUint64(p, EPOCH_NS + BigInt(Math.round(S.now(c) * 1e6)), true); return 0; }
    if (id > 3) return 28;
    const y = S.clockRead(c);
    if (!y) { writeNs(c.mem, p, S.now(c)); return 0; }
    return y.then(() => { writeNs(c.mem, p, S.now(c)); return 0; });
  });
  const syFn = sy.__fn;
  w.sched_yield = new OrigSuspending(() => {
    const c = getC(); const y = S.yieldFrom(c, "ready");
    return y ? y.then(() => syFn()) : syFn();
  });
  if (cpu === 0) {
    // CPU 0's idle: poll_oneoff on (stdin?, clock). Block in the scheduler on CPU 0's irq word instead.
    w.poll_oneoff = new OrigSuspending((inp, out, nsubs, nev) => {
      const c = getC(); const dv = new DataView(c.mem.buffer);
      let tns = -1, clockSub = -1;
      for (let i = 0; i < nsubs; i++) { const s = inp + 48 * i; if (dv.getUint8(s + 8) === 0) {
        const t = Number(dv.getBigUint64(s + 24, true)), abs = dv.getUint16(s + 40, true) & 1;
        const rel = abs ? t - Math.round(Math.max(S.G, c.T) * 1e6) : t; if (tns < 0 || rel < tns) { tns = Math.max(0, rel); clockSub = s; } } }
      const irq = Number(c.ex.wasm_host_irqs.value);
      // stdin readiness (FD_READ on fd 0) from the kernel's input queue (filled by HostVT.at -> sendInput)
      const queued = () => { const k = S.K; if (!k?.input) return 0; let q = -k.inputOffset; for (const b of k.input) q += b.length; return q; };
      const fdSubs = []; for (let i = 0; i < nsubs; i++) { const s = inp + 48 * i; if (dv.getUint8(s + 8) === 1 && dv.getUint32(s + 16, true) === 0) fdSubs.push(s); }
      const ev = (i, sub, type, nbytes) => { const e = out + 32 * i; for (let j = 0; j < 32; j += 8) dv.setBigUint64(e + j, 0n, true); dv.setBigUint64(e, dv.getBigUint64(sub, true), true); dv.setUint8(e + 10, type); dv.setBigUint64(e + 16, BigInt(nbytes), true); };
      const finish = (v) => { let n = 0; const q = fdSubs.length ? queued() : 0; if (q) for (const s of fdSubs) ev(n++, s, 1, q);
        if (v === 2 && clockSub >= 0) ev(n++, clockSub, 0, 0); dv.setUint32(nev, n, true); return 0; };
      if (fdSubs.length && queued()) return finish(0);
      const r = S.wait(c, irq, Atomics.load(new Int32Array(c.mem.buffer), irq >> 2), tns, "idle0");
      return typeof r === "number" ? finish(r) : r.then(finish);
    });
  }
}

function wrapDisk(h, d) {
  const w = Object.create(d);
  for (const m of ["read", "write", "flush", "discard", "writeZeroes"]) if (typeof d[m] === "function")
    w[m] = (...a) => { const r = d[m](...a); return r instanceof Promise ? h.op(m, r) : r; };
  return w;
}
/**
 * Boot the SMP kernel on one thread. env: { module (the rewritten kernel, compiled), runCpu (the SDK's CPU runner,
 * patched by the caller: see loadCpuRunner in detsmp.mjs), core (the SDK's core chunk), spawnCpu(fn) (installs fn as
 * the platform's CPU spawner), createKernel(opts) (the platform's createKernelOn) }. Node: detsmp.mjs boot(); the
 * browser viewer: viewer/smp-web.js. Same scheduler, same hooks: the same run on both.
 */
export async function bootOn(o, env) {
  const S = new Sched(o);
  seedEntropy(o.seed);
  const { module, runCpu, core } = env;
  globalThis.__detsmp = {
    instantiate(cpu, mod, imports) {
      wrapWasi(S, () => S.cpus[cpu], imports.wasi_snapshot_preview1, cpu);
      const inst = new WebAssembly.Instance(mod, imports);
      const mem = imports.env.memory;
      const c = S.add(cpu, inst.exports, mem);
      fillHooks(S, c, inst);
      return inst;
    },
    admit(cpu, start) { S.cpus[cpu].start = start; S.cpus[cpu].T = S.cur.T; },
  };
  env.spawnCpu((init) => {
    const handlers = [];
    const q = [];
    let h = null;
    const post = (m) => { if (h) queueMicrotask(() => h.message(m)); else q.push(m); };
    runCpu({ ...init, consoleFull: "take" }, { post });
    return { listen(x) { h = x; for (const m of q.splice(0)) queueMicrotask(() => h.message(m)); }, terminate() {} };
  });
  // CPU 0 is instantiated by the SDK's Kernel: catch that instantiate
  const oi = WebAssembly.instantiate;
  WebAssembly.instantiate = async function (m, imports) {
    if (m === module && imports?.unkernel?.wasm_cpu_start) {
      WebAssembly.instantiate = oi;
      let c0 = null;
      wrapWasi(S, () => c0, imports.wasi_snapshot_preview1, 0);
      const inst = new WebAssembly.Instance(m, imports);
      c0 = S.add(0, inst.exports, imports.env.memory);
      fillHooks(S, c0, inst);
      return inst;
    }
    return oi.call(this, m, imports);
  };
  let disks = o.disks;
  if (S.host && disks) disks = disks.map((d) => wrapDisk(S.host, d));
  if (S.host) {
    const K = core.Kernel.prototype, osb = K.setIrqBits;
    if (!osb.__hostvt) { K.setIrqBits = function (bits) { const h = globalThis.__detsmpHost; if (h && !h.applying && h.realWait) h.st.external++; return osb.call(this, bits); }; K.setIrqBits.__hostvt = true; }
    globalThis.__detsmpHost = S.host;
  }
  const vm = await env.createKernel({ kernel: module, initrd: o.initrd, cmdline: o.cmdline, memoryMiB: o.memoryMiB ?? 256, cpus: o.cpus, ...(disks ? { disks } : {}), ...(o.net ? { net: o.net } : {}) });
  S.K = vm.kernel ?? null;
  return { vm, S };
}
