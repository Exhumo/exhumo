// clock2.mjs: exhumo's instruction clock ("exhumo-clock-2"), ported from the research engine.
// Bit-identical runs/hashes to the research engine's insn clock for the same seed + parameters.
//
// Only the guest's wasi clock_time_get(MONOTONIC) import moves time, exactly once per read; performance.now() is a pure
// read (host-internal calls, module compiles, setTimeout plumbing no longer shift the run, so a run does not depend on
// host speed: a cloud hash replays on a Mac).
//   base B = B0 + (icount - IC0) * NSI + syscall cost + idle + reads * EPS (+ EPS * JITTER * u)
//   visible = B + O, O += JUMP with probability CHAOS per read (jmode raw: kept; comp: repaid as B advances)
// icount = the emulator's user-instruction counter (kw_cpu + 32). Idle sleeps (setTimeout <= IDLEMAX) fast-forward B.
// Syscall cost: see syscost.mjs (pure-wasm trampolines on sys_call_table; linear memory untouched).
import { installSyscallCost, parseCosts, CAL_FAITHFUL } from "./syscost.mjs";
import { makePP } from "./pp.mjs";

export const PROFILES = {
  faithful: { clock: "insn", nsi: 0.092, eps: 0.00005, syscost: "cal", chaos: 0 },
  explore: { clock: "insn", nsi: 60, nspread: 2, eps: 0.00005, syscost: "0", chaos: 0 },
};
/** Fill a config from its profile (explicit keys win). Returns a new object. */
export function applyProfile(C) {
  const p = PROFILES[C.profile]; if (C.profile && !p) throw new Error(`profile must be faithful or explore, not ${C.profile}`);
  const o = { ...C }; for (const [k, v] of Object.entries(p || {})) if (o[k] === undefined) o[k] = v; return o;
}

/** Install the insn clock (before unkernel creates a kernel). rj = the engine's seeded uniform RNG. */
export function installInsnClock(C, rj) {
  const NSI0 = C.nsi ?? 0.4, NSPREAD = C.nspread ?? 1, EPS = C.eps ?? 0.001, JIT = C.jitter ?? 1, JUMP = C.jump ?? 20;
  const JMODE = C.jmode || "raw", REPAY = C.repay ?? 1, IDLEMAX = C.idlemax ?? 1000, CSW = C.csw ?? 0;
  const SYSCOST = C.syscost && C.syscost !== "0" ? parseCosts(C.syscost === "cal" ? CAL_FAITHFUL : C.syscost, C.syscostScale ?? 1) : null;
  const rst = globalThis.setTimeout;
  let NSI = NSI0, B = 0, B0 = 0, IC0 = 0, idle = 0, nreads = 0, O = 0, CUR = 0, VIS = 0, lastB = 0, chaos = 0;
  let MEMO = null, cpuPtrAddr = 0, SC = null;
  const st = { onClock: null, kstats: null, sw0: 0 };
  // precision preemption (opt-in, C.pp = { p, qmax, jump }): see ppStep in lib/pp.mjs. Off: nothing below runs.
  const PP = C.pp ? makePP(C.pp, rj, () => MEMO, () => cpuPtrAddr, (ms) => { O += ms; }) : null;
  const icount = () => { if (!MEMO || !cpuPtrAddr) return 0; const dv = new DataView(MEMO.buffer); const p = dv.getUint32(cpuPtrAddr, true); return p ? Number(dv.getBigUint64(p + 32, true)) : 0; };
  const sysNs = () => (SC ? Number(SC.ns.value) : 0) + (CSW && st.kstats ? (st.kstats.switches - st.sw0) * CSW : 0);
  const repay = () => { const d = Math.max(0, B - lastB); lastB = B; if (JMODE === "comp" && O > 0) O = Math.max(0, O - d * REPAY); };
  function advance() {
    nreads++;
    B = Math.max(B, B0 + (icount() - IC0) * NSI / 1e6 + sysNs() / 1e6 + idle + (EPS ? nreads * EPS + EPS * JIT * rj() : 0));
    repay();
    if (chaos && rj() < chaos) O += JUMP;
    VIS = Math.max(VIS, B + O);
    return VIS;
  }
  performance.now = () => CUR;
  Date.now = () => 1796000000000 + Math.floor(CUR);
  globalThis.setTimeout = (fn, ms = 0, ...a) => { if (ms > 0 && ms <= IDLEMAX) { idle += ms; B += ms; repay(); VIS = Math.max(VIS, B + O); CUR = Math.max(CUR, VIS); ms = 0; } return rst(fn, ms, ...a); };
  const oi = WebAssembly.instantiate;
  WebAssembly.instantiate = async function (m, imports) {
    const w = imports?.wasi_snapshot_preview1, isKernel = !!(w?.clock_time_get && imports?.env?.memory);
    if (isKernel) {
      MEMO = imports.env.memory; cpuPtrAddr = 0; SC = null; const orig = w.clock_time_get;
      w.clock_time_get = function (id, p, t) {
        if (id === 0) return orig(id, p, t); // CLOCK_REALTIME = Date.now() = epoch + CUR
        if (PP) PP.hook();
        const v = advance(); const keep = CUR; CUR = v;
        if (st.onClock) st.onClock();
        const r = orig(id, p, t); CUR = Math.max(keep, VIS); return r;
      };
    }
    const r = await oi.call(this, m, imports); const inst = r.instance ?? r;
    if (isKernel && inst.exports?.wasm_kw_cpu) { cpuPtrAddr = Number(inst.exports.wasm_kw_cpu.value); if (SYSCOST) SC = installSyscallCost(inst.exports, imports.env.memory, SYSCOST); }
    return r;
  };
  return {
    st,
    now: () => VIS,
    icount,
    nsi: () => NSI,
    /** Call after the engine reseeded its RNGs. base = { V, ic } of a snapshot, or null for a fresh boot. */
    reset(base, nominal = false) {
      const drawn = NSPREAD > 1 ? NSI0 * Math.pow(NSPREAD, 2 * rj() - 1) : NSI0; // seeded CPU speed, log-uniform
      NSI = nominal ? NSI0 : drawn; // the snapshot boot runs at the nominal speed (the draw is still consumed)
      const t = base ? base.V : 0; B = B0 = VIS = CUR = lastB = t; O = 0; idle = 0; nreads = 0; st.sw0 = 0; IC0 = base ? base.ic : 0;
      PP?.reset(!nominal); // a fork's snapshot boot runs without precision preemption
    },
    setChaos(c) { chaos = c; },
    attach(vm) { st.kstats = vm.kernel?.stats ?? null; st.sw0 = st.kstats?.switches ?? 0; },
    detach() { MEMO = null; cpuPtrAddr = 0; SC = null; st.kstats = null; },
    info: () => ({ nsi: NSI, reads: nreads, ...(PP ? { pp: PP.stats() } : {}), sysCalls: SC ? Number(SC.n.value) : undefined, sysMs: SC ? Number(SC.ns.value) / 1e6 : undefined }),
    config: { ...(PP ? { pp: PP.params } : {}), nsi: NSI0, nspread: NSPREAD, eps: EPS, jitter: JIT, jmode: JMODE, idlemax: IDLEMAX, syscost: SYSCOST ? C.syscost : "0", syscostScale: C.syscostScale ?? 1, csw: CSW },
  };
}
