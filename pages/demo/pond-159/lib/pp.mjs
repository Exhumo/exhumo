// pp.mjs: precision preemption (opt-in exploration: --pp p=0.1,qmax=5000,jump=4; explore/faithful and exhumo-park-1).
//
// Chaos jumps land on guest clock reads, so a preemption can only happen where the program (or the kernel) reads the
// clock. Precision preemption puts one anywhere: at a guest clock read, with seeded probability p, it shortens the
// emulator's instruction budget (kw_cpu->budget, offset 24 of the struct that the wasm_kw_cpu export points to;
// the user-instruction count is at offset 32) to a seeded Q in 1..qmax, so the emulator stops exactly Q user
// instructions later and enters the kernel, which reads the clock. At that read (budget 0) the visible clock jumps by
// `jump` ms: the timer tick is due, and the task that was running is preempted at that very instruction.
// Every decision comes from the engine's seeded RNG and the guest's own instruction count: the same seed and
// parameters give the same run. Runs without --pp never call this code (their hashes do not change).

export const PP_DEFAULTS = { p: 0.1, qmax: 5000, jump: 4 };

/** "p=0.1,qmax=5000,jump=4" | {p,qmax,jump} | true -> { p, qmax, jump } (validated) */
export function parsePP(spec) {
  if (spec === undefined || spec === null || spec === false || spec === "" || spec === "off" || spec === "false") return null;
  let o = {};
  if (typeof spec === "object") o = { ...spec };
  else if (spec !== true && spec !== "true" && spec !== "on") {
    for (const part of String(spec).split(",").map((x) => x.trim()).filter(Boolean)) {
      const m = part.match(/^(p|qmax|jump)=([0-9.eE+-]+)$/);
      if (!m) throw new Error(`--pp wants p=<prob>,qmax=<insns>,jump=<ms> (e.g. --pp p=0.1,qmax=5000,jump=4), not "${part}"`);
      o[m[1]] = +m[2];
    }
  }
  const r = { p: +(o.p ?? PP_DEFAULTS.p), qmax: +(o.qmax ?? PP_DEFAULTS.qmax), jump: +(o.jump ?? PP_DEFAULTS.jump) };
  if (!(r.p > 0 && r.p <= 1)) throw new Error(`--pp p must be in (0, 1], not ${r.p}`);
  if (!Number.isInteger(r.qmax) || r.qmax < 1) throw new Error(`--pp qmax must be an integer >= 1 (user instructions), not ${r.qmax}`);
  if (!(r.jump >= 0)) throw new Error(`--pp jump must be >= 0 (ms), not ${r.jump}`);
  return r;
}
export const ppFlag = (pp) => `--pp p=${pp.p},qmax=${pp.qmax},jump=${pp.jump}`;

/**
 * makePP(pp, rj, mem, cpuPtr, jump) -> { hook, reset(on), stats }. hook() is called at each guest clock read, before
 * the read takes its value; jump(ms) adds to the visible clock. mem() -> the kernel's WebAssembly.Memory, cpuPtr() ->
 * the address of the wasm_kw_cpu global's target pointer (0 while unknown).
 */
export function makePP(pp, rj, mem, cpuPtr, jump) {
  const P = parsePP(pp);
  let arm = -1, on = true, armed = 0, fired = 0;
  return {
    hook() {
      if (!on) return;
      const M = mem(), a = cpuPtr(); if (!M || !a) return;
      const dv = new DataView(M.buffer); const p = dv.getUint32(a, true); if (!p) return;
      const ic = Number(dv.getBigUint64(p + 32, true)), bud = Number(dv.getBigUint64(p + 24, true));
      if (arm >= 0 && (bud === 0 || ic >= arm)) { // the armed stop (budget 0 at the kernel's clock read), or it passed
        if (bud === 0) { fired++; jump(P.jump); }
        arm = -1;
      }
      if (arm < 0 && bud > 1 && rj() < P.p) {
        const q = 1 + Math.floor(rj() * Math.min(P.qmax, bud - 1));
        dv.setBigUint64(p + 24, BigInt(q), true); arm = ic + q; armed++;
      }
    },
    reset(o = true) { arm = -1; on = o; armed = 0; fired = 0; },
    stats: () => ({ armed, fired }),
    params: P,
  };
}
