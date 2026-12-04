// park.mjs: exhumo-park-1, the canonical park clock (opt-in: --clock exhumo-park-1).
//
// exhumo-park-1 is exhumo-clock-1 (every performance.now() is one draw: V += step*(1+jitter*u), plus jump ms with
// probability chaos; Date.now = epoch + V; host setTimeout <= 1 s fast-forwards V) with a fixed park schedule:
//   * at guest clock reads K, 2K, 3K, ... (K = park.every, unit "reads") EVERY run asks the kernel for a snapshot point
//     (vm.snapshot({ stop: false, dropCaches: false })), whether or not anything is kept;
//   * at the snapshot point the host takes the restore path on the same instance ("in-place re-entry"): (zeroFree) zero
//     the free pages, clear the pending-interrupt word, unwind CPU 0's idle stack by a sentinel throw out of the import
//     (onTrap ignores it) and start kw_resume on a fresh JSPI stack: exactly what a restore of that memory does;
//   * clock reads made by the host inside the snapshot point, and by createKernel({ restore }) outside any wasm frame,
//     are free (they return V and draw nothing). Guest reads always draw, in every run alike.
// So a run that keeps the memory of a park point and a run that does not are the same run, and restoring a kept park
// point (same clock and PRNG state) and running to the end gives the uninterrupted run, byte for byte. A fork is the
// same run with the PRNG streams switched at a park point: from boot or from the snapshot, the same result.
// exhumo-clock-1 runs never load this module: their hashes do not change.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { makePP } from "./pp.mjs";
import * as Engine from "../engine/index.mjs"; // the engine layer (docs/engine-interface.md)

export const PARK_CLOCK = "exhumo-park-1";
export const PARK_DEFAULT_EVERY = 4000;

/** schedule parameters of the park clock, normalized: { park: { every, unit: "reads" }, zeroFree } */
export function parkParams(o = {}) {
  const src = o.park && typeof o.park === "object" ? o.park : {};
  const every = +(o["park-every"] ?? o.parkEvery ?? src.every ?? PARK_DEFAULT_EVERY);
  if (!Number.isInteger(every) || every < 100) throw new Error(`--park-every must be an integer >= 100 (guest clock reads), not ${o["park-every"] ?? o.parkEvery ?? src.every}`);
  const unit = src.unit ?? "reads"; if (unit !== "reads") throw new Error(`park unit must be "reads", not ${unit}`);
  const zf = o["zero-free"] ?? o.zeroFree;
  const zeroFree = zf === undefined || zf === null ? true : !(zf === false || zf === "false" || zf === "0" || zf === 0);
  return { park: { every, unit }, zeroFree };
}

/** the flags that select these park parameters (printed replay commands carry them) */
export const parkFlags = (p) => [`--park-every ${p.park?.every ?? PARK_DEFAULT_EVERY}`, ...(p.zeroFree === false ? ["--zero-free false"] : [])];
/** short label: exhumo-park-1/4000 (+nz without zeroing) */
export const parkLabel = (p) => `${PARK_CLOCK}/${p.park?.every ?? PARK_DEFAULT_EVERY}${p.zeroFree === false ? "+nz" : ""}`;

/**
 * Install the park clock (before unkernel creates a kernel). Returns the clock state S:
 *   S.V, S.n (draws so far), S.chaos, S.replay (Set of read indices that jump, or null: draw), S.jumps (jump reads),
 *   S.seed(seed), S.save() -> state, S.load(state, jumps), S.onRead (hook after each draw), S.reseed(seed).
 */
export function installParkClock({ step = 0.02, jitter = 1, jump = 4, pp = null } = {}) {
  const M = (1n << 64n) - 1n; const rst = globalThis.setTimeout;
  const STEP = +step, JIT = +jitter, JUMP = +jump;
  const S = { V: 0, s: 1n, j: 1, n: 0, chaos: 0, replay: null, jumps: [], lastJump: false, hostFree: false, ckFree: false, onRead: null, onPark: null, rst };
  const rj = () => { let j = S.j; j ^= j << 13; j >>>= 0; j ^= j >>> 17; j ^= j << 5; j >>>= 0; S.j = j; return j / 4294967296; };
  performance.now = () => {
    if (S.hostFree) return S.V;
    if (S.ckFree && !/\(wasm/.test(new Error().stack)) return S.V; // createKernel({ restore }): the host's reads are free
    const u = rj(); const jr = S.chaos ? rj() : 1; S.n++;
    const jmp = S.replay ? S.replay.has(S.n) : jr < S.chaos;
    S.V += STEP * (1 + JIT * u) + (jmp ? JUMP : 0); S.lastJump = jmp; if (jmp) S.jumps.push(S.n);
    if (S.onPark) S.onPark();
    if (S.onRead) S.onRead();
    return S.V;
  };
  Date.now = () => 1796000000000 + Math.floor(S.V);
  crypto.getRandomValues = (a) => { const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength); let s = S.s; for (let i = 0; i < u.length; i++) { s ^= (s << 13n) & M; s ^= s >> 7n; s ^= (s << 17n) & M; u[i] = Number(s & 255n); } S.s = s; return a; };
  globalThis.setTimeout = (fn, ms = 0, ...a) => { if (ms > 0 && ms <= 1000) { S.V += ms; ms = 0; } return rst(fn, ms, ...a); };
  // precision preemption (opt-in, lib/pp.mjs): its hook runs at each guest clock_time_get, before the read draws; a
  // fired stop adds its jump to V. Without pp, the kernel instantiation is not touched at all.
  if (pp) {
    let MEMO = null, cpuPtrAddr = 0;
    S.pp = makePP(pp, rj, () => MEMO, () => cpuPtrAddr, (ms) => { S.V += ms; });
    const oi = WebAssembly.instantiate;
    WebAssembly.instantiate = async function (m, imports) {
      const w = imports?.wasi_snapshot_preview1, isKernel = !!(w?.clock_time_get && imports?.env?.memory);
      if (isKernel) {
        MEMO = imports.env.memory; cpuPtrAddr = 0; const orig = w.clock_time_get;
        w.clock_time_get = function (id, p, t) { if (id !== 0 && !S.hostFree) S.pp.hook(); return orig(id, p, t); };
      }
      const r = await oi.call(this, m, imports); const inst = r.instance ?? r;
      if (isKernel && inst.exports?.wasm_kw_cpu) cpuPtrAddr = Number(inst.exports.wasm_kw_cpu.value);
      return r;
    };
  }
  S.reseed = (seed) => { S.s = BigInt(seed) * 0x9e3779b97f4a7c15n & M || 1n; S.j = (seed * 2654435761) >>> 0 || 1; };
  S.seed = (seed) => { S.V = 0; S.n = 0; S.jumps = []; S.reseed(seed); S.pp?.reset(); };
  S.save = () => ({ V: S.V, s: S.s, j: S.j, n: S.n, jumps: S.jumps.length });
  S.load = (st, jumps = []) => { S.V = st.V; S.s = BigInt(st.s); S.j = st.j; S.n = st.n; S.jumps = jumps.slice(0, st.jumps); };
  S.free = async (fn) => { const h = S.hostFree; S.hostFree = true; try { return await fn(); } finally { S.hostFree = h; } };
  return S;
}

/** the compiled kernel Module, compiled with free clock reads (used by restores only; a boot compiles its own) */
let KMOD = null;
export async function parkKernelModule(U, S) {
  return (KMOD ??= await S.free(() => U.loadKernelModule(Engine.kernelWasmBytes())));
}

const REENTER = Symbol("exhumo park re-entry");
const cpuS = (c0) => { const c = process.cpuUsage(c0); return (c.user + c.system) / 1e6; };

/** take the restore path on the live instance (see the header), then leave the import by the sentinel throw */
function reenter(K, w, freeMap, freeBits, zeroFree, ctx) {
  const c0 = process.cpuUsage();
  if (w) { K.snapshotWaiter = null; w.resolve(null); }
  const u8 = K.u8(); const bits = Number(freeBits ?? 0);
  if (zeroFree && bits) {
    const bm = u8.subarray(Number(freeMap), Number(freeMap) + Math.ceil(bits / 8)); const pages = Math.min(bits, Math.floor(u8.byteLength / 4096));
    for (let pg = 0; pg < pages;) {
      const b = bm[pg >> 3];
      if ((pg & 7) === 0 && pg + 8 <= pages && (b === 0 || b === 255)) { if (b === 255) u8.fill(0, pg * 4096, (pg + 8) * 4096); pg += 8; continue; }
      if (b & (1 << (pg & 7))) u8.fill(0, pg * 4096, (pg + 1) * 4096); pg++;
    }
  }
  K.dv().setUint32(K.irqAddr, 0, true);
  ctx.reenters++; ctx.reCpu += cpuS(c0);
  queueMicrotask(() => { WebAssembly.promising(K.exports.kw_resume)().then(() => K.fatal("kw_resume returned"), (e) => K.onTrap(e)); });
  throw REENTER;
}

/**
 * One park-clock run of one kernel instance, from boot (from = null) or from a kept park point, to KA_DONE.
 * o: { U, S, initrd, cmdline, mem, every, zeroFree, tmo, from: { snap, st, prefix, jumps } | null,
 *      want(idx) -> keep this park point's memory?, onCapture(idx, snap, st, prefix), onPark(idx, st),
 *      reseed: { k, seed } | null (fork: switch the PRNG streams at park point k),
 *      onData(out, stop) (out = this instance's output so far; stop(why) ends the run early), onKernel(vm),
 *      bootKernel: a compiled kernel Module for a boot (see below) }
 * -> { out (prefix + output), why: "done"|"timeout"|<stop reason>, parks, reenters, reCpu, copyCpu, ckCpu, cpu }
 */
export async function parkRun(o) {
  const { U, S } = o; const rst = S.rst;
  const ctx = { pi: 0, parks: 0, parkErr: 0, reenters: 0, reCpu: 0, copyCpu: 0, ckCpu: 0 };
  const c0 = process.cpuUsage();
  let restore = null, prefix = "";
  if (o.from) {
    S.load(o.from.st, o.from.jumps || []); ctx.pi = o.from.st.pi; prefix = o.from.prefix || ""; restore = o.from.snap;
    if (o.reseed && o.reseed.k === o.from.st.pi) S.reseed(o.reseed.seed);
  }
  const base = { initrd: o.initrd, cmdline: o.cmdline, memoryMiB: o.mem ?? 256 };
  let vm;
  if (restore) {
    const kernel = await parkKernelModule(U, S);
    const k0 = process.cpuUsage(); S.ckFree = true;
    try { vm = await U.createKernel({ ...base, restore, kernel }); } finally { S.ckFree = false; }
    ctx.ckCpu += cpuS(k0);
  } else if (o.bootKernel) {
    // a pre-compiled Module: createKernel then skips the one clock read it makes to time the compile, so make that
    // read here (same draw, same read index), as lib/explain-runner.mjs does on exhumo-clock-1
    performance.now(); vm = await U.createKernel({ ...base, kernel: o.bootKernel });
  } else vm = await U.createKernel(base); // a boot compiles the kernel itself: those clock reads draw (as exhumo-clock-1)
  o.onKernel?.(vm);
  const K = vm.kernel; const osp = K.snapshotPoint.bind(K);
  let out = ""; const dec = new TextDecoder();
  let inFlight = null;
  if (!K.__exhumoPark) { K.__exhumoPark = 1; const ot = K.onTrap.bind(K); K.onTrap = (e) => (e === REENTER ? undefined : ot(e)); }
  K.snapshotPoint = (result, blocker, freeMap, freeBits) => {
    const w = K.snapshotWaiter; const p = inFlight; inFlight = null;
    const st = { V: S.V, s: "0x" + S.s.toString(16), j: S.j, n: S.n, pi: ctx.pi, outLen: out.length, jumps: S.jumps.length };
    if (o.reseed && ctx.pi === o.reseed.k) S.reseed(o.reseed.seed); // fork: the PRNG streams switch at this park point
    ctx.parks++;
    S.hostFree = true;
    try {
      if (!w || !p) return osp(result, blocker, freeMap, freeBits);
      if (result) { ctx.parkErr++; return osp(result, blocker, freeMap, freeBits); }
      p.st = st; o.onPark?.(p.idx, st, prefix + out.slice(0, st.outLen));
      if (!p.copy) return reenter(K, w, freeMap, freeBits, o.zeroFree, ctx);
      const k0 = process.cpuUsage(); osp(result, blocker, freeMap, freeBits); ctx.copyCpu += cpuS(k0);
      return reenter(K, null, freeMap, freeBits, o.zeroFree, ctx);
    } finally { S.hostFree = false; }
  };
  S.onPark = () => {
    if (!o.every || inFlight || S.n < (ctx.pi + 1) * o.every) return;
    const idx = ++ctx.pi; const copy = !!o.want?.(idx);
    const p = inFlight = { idx, copy, st: null };
    vm.snapshot({ stop: false, dropCaches: false }).then((snap) => {
      if (snap && copy) o.onCapture?.(idx, snap, p.st, prefix + out.slice(0, p.st.outLen));
    }, () => { ctx.parkErr++; });
  };
  let finish; const done = new Promise((r) => (finish = r));
  const stop = (why) => finish(why);
  vm.onOutput((b) => { out += dec.decode(b, { stream: true }); if (out.includes("KA_DONE")) finish("done"); else o.onData?.(out, stop); });
  const tm = rst(() => finish("timeout"), o.tmo ?? 300000);
  const why = await done; clearTimeout(tm); S.onPark = null;
  // let the guest finish its power-down: "KA_DONE" and "status=N" can arrive in different output chunks
  const ex = vm.exited ?? vm.kernel?.exited; if (ex && why === "done") await Promise.race([ex, new Promise((q) => rst(q, 3000))]);
  try { await vm.stop?.(); } catch {}
  if (globalThis.__unkernelReap) { globalThis.__unkernelReap(vm.kernel); for (let i = 0; i < 3; i++) await new Promise((q) => setImmediate(q)); }
  return { out: prefix + out, why, parks: ctx.parks, parkErr: ctx.parkErr, reenters: ctx.reenters, reCpu: +ctx.reCpu.toFixed(3), copyCpu: +ctx.copyCpu.toFixed(3), ckCpu: +ctx.ckCpu.toFixed(3), cpu: +cpuS(c0).toFixed(3) };
}

/** a kept park point on disk: gzip(encodeSnapshot) + its clock state (JSON). Compact: ~1/3 of the raw snapshot. */
export function encodePark(U, snap, st, prefix, jumps, level = 6) {
  const body = U.encodeSnapshot(snap);
  const digest = createHash("sha256").update(body).digest("hex").slice(0, 12);
  return { gz: gzipSync(body, { level }), meta: { st, prefix, jumps: jumps.slice(0, st.jumps), raw: body.length, digest } };
}
export function decodePark(U, gz, meta) {
  // a park point can come from a capsule (a stranger's file): inflate no more than the snapshot size it records, so a
  // few MB of gzip cannot become gigabytes on the host (encodePark always records raw)
  const raw = meta?.raw;
  if (!Number.isSafeInteger(raw) || raw <= 0 || raw > 17 * 2 ** 30) throw new Error("park point: no valid raw snapshot size in its metadata");
  let body; try { body = gunzipSync(gz, { maxOutputLength: raw }); } catch (e) { throw new Error(`park point: the snapshot does not inflate to its recorded ${raw} bytes (${e.code || e.message})`); }
  if (body.length !== raw) throw new Error(`park point: the snapshot inflates to ${body.length} bytes, its metadata says ${raw}`);
  return { snap: U.decodeSnapshot(new Uint8Array(body.buffer, body.byteOffset, body.byteLength)), st: meta.st, prefix: meta.prefix, jumps: meta.jumps };
}
