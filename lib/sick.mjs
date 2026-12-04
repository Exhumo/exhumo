// sick.mjs: a "sick CI machine" schedule (opt-in: --sick gentle). Seeded, deterministic timing perturbations.
//
// Exhumo's virtual machine is perfectly regular: it never stalls, its disk is instant, and it boots at the same
// wall-clock instant in every seed. A CI runner is not: host steal and cgroup throttling pause the whole guest, busy
// episodes slow it down, fsync takes milliseconds, and the job starts at any time of day. Timing bugs with a fixed
// budget (a 50 ms sleep "to wait for compaction", a 250 ms tolerance) break there and not here. --sick adds that
// machine, from a seeded RNG of its own, on top of the engine's clock:
//   MONOTONIC (wasi clock id 1)  value += D          D = accumulated lost time (ns), never decreasing
//   REALTIME  (wasi clock id 0)  value += E + D      E = seeded boot wall-clock offset
// D grows by
//   * stalls: whole-guest pauses, Poisson in raw guest time (short ones, and rare long ones);
//   * slowdown: during "busy" episodes every raw ms costs f ms (f drawn in [fmin, fmax]); stall rates x busyMul;
//   * slow disk: pure-wasm trampolines on sys_call_table (lib/syscost.mjs, weight 0: they add nothing to the engine's
//     clock) count disk syscalls; each new call draws a latency that is added at the next clock read.
// Every draw comes from this module's RNG, reseeded from the seed at each new kernel instance, and happens only at a
// guest clock read: the engine's own RNG draws are unchanged and a seed replays bit for bit. Runs without --sick never
// load this file (their hashes do not change).
//
// The model and its RNG are the research model "sick-1" (sick-CI study, sick.mjs v2) ported as is; the only profile
// offered is the one validated there: "gentle" (stalls <= 50 ms, rare stalls <= 300 ms, slowdown <= 1.5x, fsync-class
// disk latency <= 50 ms), which gave 0 symptom hits on fixed builds while keeping the catches of the full model.
import { installSyscallCost } from "./syscost.mjs";

export const SICK_VERSION = "sick-1";
/** The profiles. gentle = plan-a1.json "gentle" of the sick-CI study (Addendum A1), unchanged. */
export const SICK_PROFILES = {
  gentle: {
    epochDays: 365,
    shortRate: 3, shortMed: 5, shortSig: 0.8, shortMax: 50,
    longRate: 0.05, longMed: 100, longSig: 0.8, longMax: 300,
    busyRate: 0.1, busyMed: 500, busyMax: 2000, busyMul: 2,
    fmin: 1.1, fmax: 1.5,
    disk: true,
    syncMed: 1, syncSig: 1.0, syncMax: 50,
    metaMed: 0.05, metaSig: 1.0, metaMax: 5,
    pioMed: 0.05, pioSig: 1.0, pioMax: 5,
  },
};
export const SICK_NAMES = Object.keys(SICK_PROFILES);
export const SICK_LABEL = { gentle: "sick CI (gentle): stalls <= 50 ms, rare 300 ms stalls, slowdown <= 1.5x, slow disk <= 50 ms, seeded boot time" };

/** "gentle" | { profile: "gentle", version } | off/none/false/"" -> { profile, version } or null (validated) */
export function parseSick(spec) {
  if (spec === undefined || spec === null || spec === false || spec === "" || spec === "off" || spec === "none" || spec === "false" || spec === "0") return null;
  let name, version = SICK_VERSION;
  if (typeof spec === "object") { name = spec.profile; if (spec.version !== undefined) version = spec.version; for (const k of Object.keys(spec)) if (!["profile", "version"].includes(k)) throw new Error(`--sick: unknown field ${k} (a sick schedule is a profile name: ${SICK_NAMES.join(", ")})`); }
  else name = String(spec).trim();
  if (!Object.hasOwn(SICK_PROFILES, name)) throw new Error(`--sick must be ${SICK_NAMES.join(" or ")} (or off), not ${name}`);
  if (version !== SICK_VERSION) throw new Error(`--sick: model ${version} is not this exhumo's (${SICK_VERSION}): replay it with the exhumo that recorded it`);
  return { profile: name, version };
}
export const sickFlag = (s) => `--sick ${s.profile}`;
/** the model's parameters for a parsed sick schedule (all times in ms; rates per second of raw guest time) */
export function sickParams(s) {
  const S = SICK_PROFILES[parseSick(s).profile];
  return {
    epochDays: S.epochDays ?? 0,
    shortRate: S.shortRate ?? 0, shortMed: S.shortMed ?? 10, shortSig: S.shortSig ?? 0.8, shortMax: S.shortMax ?? 100,
    longRate: S.longRate ?? 0, longMed: S.longMed ?? 300, longSig: S.longSig ?? 0.8, longMax: S.longMax ?? 2000,
    busyRate: S.busyRate ?? 0, busyMed: S.busyMed ?? 1000, busyMax: S.busyMax ?? 5000, busyMul: S.busyMul ?? 4,
    fmin: S.fmin ?? 1, fmax: S.fmax ?? 1,
    disk: S.disk ?? false,
    syncMed: S.syncMed ?? 2, syncSig: S.syncSig ?? 1.0, syncMax: S.syncMax ?? 200,
    metaMed: S.metaMed ?? 0.05, metaSig: S.metaSig ?? 1.0, metaMax: S.metaMax ?? 10,
    pioMed: S.pioMed ?? 0.05, pioSig: S.pioSig ?? 1.0, pioMax: S.pioMax ?? 20,
  };
}

// ---- RNG: splitmix64 -> xorshift128+ (the research model's, unchanged)
function mkRng(seed) {
  let x = (BigInt(seed) * 0x9E3779B97F4A7C15n + 0x5A1C1C1Dn) & ((1n << 64n) - 1n);
  const sm = () => { x = (x + 0x9E3779B97F4A7C15n) & ((1n << 64n) - 1n); let z = x; z = ((z ^ (z >> 30n)) * 0xBF58476D1CE4E5B9n) & ((1n << 64n) - 1n); z = ((z ^ (z >> 27n)) * 0x94D049BB133111EBn) & ((1n << 64n) - 1n); return z ^ (z >> 31n); };
  let a = sm(), b = sm(); const M = (1n << 64n) - 1n;
  return () => { let s1 = a; const s0 = b; a = s0; s1 ^= (s1 << 23n) & M; b = s1 ^ s0 ^ (s1 >> 17n) ^ (s0 >> 26n); return Number(((b + s0) & M) >> 11n) / 9007199254740992; };
}
const lognorm = (u1, u2, med, sigma) => med * Math.exp(sigma * Math.sqrt(-2 * Math.log(1 - u1)) * Math.cos(2 * Math.PI * u2));
const DISK = {
  sync: /^(fsync|fdatasync|sync_file_range|syncfs|sync|msync)$/,
  meta: /^(openat|openat2|renameat|renameat2|unlinkat|mkdirat|ftruncate|fallocate|linkat|symlinkat)$/,
  pio: /^(pread64|pwrite64|preadv|pwritev|preadv2|pwritev2)$/,
};

/**
 * installSick(spec) -> { setSeed(seed), stats(), header } . Call BEFORE the engine installs its own clock (the engine's
 * clock wraps the kernel's clock import first, then this wrapper reads and edits the value the guest sees).
 * setSeed(seed): the seed of the next kernel instance (each instance starts a fresh model state from it).
 */
export function installSick(spec) {
  const P = sickParams(spec);
  let seed = 0, cur = null;
  const newState = (sd) => {
    const rnd = mkRng(sd * 7919); // the repetition does not change the draws: a replay rep must be identical
    const E = P.epochDays ? Math.floor(rnd() * P.epochDays * 86400e3) : 0; // ms
    return { seed: sd, rnd, E, D: 0, lastRaw: null, busyUntil: -1, f: 1,
      st: { stalls: 0, stallMs: 0, long: 0, maxStall: 0, slowMs: 0, busy: 0, diskCalls: 0, diskMs: 0, maxDisk: 0, rtReads: 0, monoReads: 0, epochMs: E } };
  };
  const addStall = (s, ms, long) => { s.D += ms; s.st.stalls++; s.st.stallMs += ms; if (long) s.st.long++; if (ms > s.st.maxStall) s.st.maxStall = ms; };
  // one guest MONOTONIC read, raw (engine) value in ms; counts = new disk syscalls by class since the last read
  function step(s, raw, counts) {
    if (s.lastRaw === null) { s.lastRaw = raw; return; }
    const dt = raw - s.lastRaw; s.lastRaw = raw; if (!(dt > 0) && !counts) return;
    const r = s.rnd;
    if (dt > 0) {
      const busy = raw < s.busyUntil;
      if (busy && s.f > 1) { const add = dt * (s.f - 1); s.D += add; s.st.slowMs += add; }
      const mul = busy ? P.busyMul : 1;
      if (P.shortRate && r() < 1 - Math.exp(-P.shortRate * mul * dt / 1000)) addStall(s, Math.min(P.shortMax, Math.max(0.1, lognorm(r(), r(), P.shortMed, P.shortSig))), false);
      if (P.longRate && r() < 1 - Math.exp(-P.longRate * mul * dt / 1000)) addStall(s, Math.min(P.longMax, Math.max(1, lognorm(r(), r(), P.longMed, P.longSig))), true);
      if (P.busyRate && !busy && r() < 1 - Math.exp(-P.busyRate * dt / 1000)) {
        s.busyUntil = raw + Math.min(P.busyMax, lognorm(r(), r(), P.busyMed, 0.7)); s.f = P.fmin + (P.fmax - P.fmin) * r(); s.st.busy++;
      }
    }
    if (counts) {
      const busy = raw < s.busyUntil;
      for (const [cls, n] of counts) for (let i = 0; i < n; i++) {
        const med = P[cls + "Med"] * (busy ? 3 : 1);
        const ms = Math.min(P[cls + "Max"], lognorm(r(), r(), med, P[cls + "Sig"]));
        s.D += ms; s.st.diskCalls++; s.st.diskMs += ms; if (ms > s.st.maxDisk) s.st.maxDisk = ms;
      }
    }
  }
  const oi = WebAssembly.instantiate;
  WebAssembly.instantiate = async function (m, imports) {
    const w = imports?.wasi_snapshot_preview1, isKernel = !!(w?.clock_time_get && imports?.env?.memory);
    let diskCnt = null;
    if (isKernel) {
      const s = cur = newState(seed);
      const mem = imports.env.memory, inner = w.clock_time_get;
      w.clock_time_get = function (id, p, t) {
        const r = inner(id, p, t);
        if (r !== 0) return r;
        const ptr = Number(t), dv = new DataView(mem.buffer);
        let v = dv.getBigUint64(ptr, true);
        if (id === 0) { s.st.rtReads++; v += BigInt(Math.round((s.E + s.D) * 1e6)); }
        else if (id === 1) {
          s.st.monoReads++;
          let counts = null;
          if (diskCnt) { const c = diskCnt(); if (c) counts = c; }
          step(s, Number(v) / 1e6, counts);
          v += BigInt(Math.round(s.D * 1e6));
        }
        dv.setBigUint64(ptr, v, true);
        return r;
      };
    }
    const res = await oi.call(this, m, imports);
    if (isKernel && P.disk) {
      const ex = (res.instance ?? res).exports;
      if (!ex?.sys_call_table || !ex?.__indirect_function_table) throw new Error("--sick: this kernel exports no sys_call_table (slow disk impossible)");
      const SC = installSyscallCost(ex, imports.env.memory, { _default: 0 }); // weight 0: count only, no engine time
      const cls = {}; for (const nm of Object.keys(SC.weights)) for (const [k, re] of Object.entries(DISK)) if (re.test(nm)) cls[nm] = k;
      let last = {};
      const raw = () => { const c = SC.counts(); let out = null; for (const [nm, n] of Object.entries(c)) { const k = cls[nm]; if (!k) continue; const d = n - (last[nm] || 0); if (d > 0) (out ??= new Map()).set(k, (out.get(k) || 0) + d); } if (out) last = c; return out; };
      let lastN = -1n; diskCnt = () => { const n = SC.n.value; if (n === lastN) return null; lastN = n; return raw(); };
    }
    return res;
  };
  return {
    setSeed(sd) { seed = sd; },
    /** the current kernel's model counters (null before the first kernel), rounded as the research driver did */
    stats: () => (cur ? Object.fromEntries(Object.entries(cur.st).map(([k, v]) => [k, typeof v === "number" ? +v.toFixed(3) : v])) : null),
    header: { version: SICK_VERSION, profile: parseSick(spec).profile, params: P },
  };
}
