// adapt.mjs: ADAPTIVE fork tree (engine3, part A).
//
//   node adapt.mjs <initrd> -- <prog args...>
//
// 1. reference: REF boot seeds -> fail rate, distinct failure hashes, failure-signature families, CPU per seed.
// 2. level 1: a plain nominal run gives the run length T; ONE nominal run then takes NC1 non-stop snapshots spread over
//    [LO1*T, HI1*T] (mid:vms:...). For each candidate, latest first, PROBE seeds are forked; the latest point whose
//    probe passes stats.accept() against the reference (Fisher on the fail rate and on every signature family, plus a
//    distinct-failure-hash collapse test) is P1. Late points are cheap to probe, so scanning from the end costs little.
//    REFINE=k then tries k points between P1 and the first rejected point, chained from P1 by a nominal continuation.
//    Warns (exit 2) if no point passes.
// 3. level 2 (L2=1): sub-fork candidates are spread over the guest instructions the level-1 leaves still execute
//    (instruction-based, so children with different seeded CPU speeds sub-fork after the same amount of guest work).
//    For each candidate d, latest first, C children are run to P1+d and sub-forked M times (INHERIT=1 keeps the child's
//    CPU speed, INHERIT=k perturbs it by [1/k, k]); a child that ended before d counts as its own leaf with weight M.
//    Among accepted candidates the cheapest per leaf (child cost amortised) wins, and only if it beats level 1 by 10%.
// 4. production: N leaves from the tree, CPU measured over the whole production (prefix rebuilt and charged), the leaf
//    set re-tested against the boot reference. REPLAY=k replays k leaves 3x each from scratch and checks the hash.
// Env: PROFILE REF REFFILE PROBE NC1 LO1 HI1 REFINE L2 NSTEP2 LO2 HI2 C M INHERIT N SEED_PROD OUT FIXED FIXEDN REPLAY TREE
import { writeFileSync, appendFileSync } from "node:fs";
import { Guest, prof, recipe, cpuNow, fnOracle } from "./core3.mjs";
import { summarize, accept } from "./stats.mjs";
const env = process.env;
const argv = process.argv.slice(2), dd = argv.indexOf("--");
const [initrd] = argv.slice(0, dd); const args = argv.slice(dd + 1);
const PROFILE = env.PROFILE?.startsWith("{") ? JSON.parse(env.PROFILE) : env.PROFILE || "explore", REF = +(env.REF || 16), PROBE = +(env.PROBE || 16);
const STEP1 = +(env.STEP1 || 100), MAX1 = +(env.MAX1 || 30000), L2 = env.L2 !== "0";
const NSTEP2 = +(env.NSTEP2 || 5), C = +(env.C || 6), MM = +(env.M || 3), N = +(env.N || 40);
const INHERIT = env.INHERIT === "1" ? true : env.INHERIT ? +env.INHERIT : false; // 1 = keep parent NSI, k>1 = perturb by [1/k,k]
const OUT = env.OUT || "adapt.jsonl";
writeFileSync(OUT, "");
const log = (o) => appendFileSync(OUT, JSON.stringify(o) + "\n");
const say = (...a) => console.error("[adapt]", ...a);
const g = new Guest({ initrd, args, mem: +(env.MEM || 256) });
const ORC = env.ORACLE ? fnOracle(env.ORACLE) : null;
const rec = (phase, r, extra = {}) => { const o = { phase, ...(ORC && r.full ? { exact: ORC(r.full) } : {}), status: r.status, hash: r.hash, sig: r.sig, cpu: +r.cpu.toFixed(3), vms: r.vms, nsi: +(+r.nsi).toFixed(3), w: r.w ?? 1, path: r.path.map((L) => ({ seed: L.seed, prof: L.prof, ...(L.nominal ? { nominal: true } : {}), ...(L.inherit ? { inherit: L.inherit } : {}), ...(L.at ? { at: L.at } : {}) })), ...extra }; log(o); return r; };
const fmtS = (S) => `FAIL ${S.failW.toFixed(1)}/${S.w.toFixed(0)} (${(100 * S.rate).toFixed(0)}%), distinct fail ${S.distinctFail}/${S.nFail} (all ${S.distinct}/${S.n}), sigs ${[...S.sigs].map(([k, v]) => `${v.toFixed(0)}x ${k.slice(0, 70)}`).join(" | ")}`;
const phaseCpu = {};
const tick = (ph, c) => (phaseCpu[ph] = (phaseCpu[ph] || 0) + c);
const L0 = (at) => ({ seed: 0, prof: PROFILE, nominal: true, at });

// ---- 1. reference
let refRuns = [];
if (env.REFFILE) { const { readFileSync } = await import("node:fs"); refRuns = readFileSync(env.REFFILE, "utf8").split("\n").filter((l) => l.includes('"phase":"ref"')).map((l) => JSON.parse(l)).slice(0, REF); for (const r of refRuns) log(r); }
else for (let s = 1; s <= REF; s++) { const r = await g.runPath([{ seed: s, prof: PROFILE }]); tick("ref", r.cpu); refRuns.push(rec("ref", r)); say(`ref seed ${s}: ${r.status} ${r.hash} cpu ${r.cpu.toFixed(2)} ${r.sig.slice(0, 60)}`); }
const REFS = summarize(refRuns); const refCpu = refRuns.reduce((t, r) => t + r.cpu, 0) / refRuns.length;
say(`REFERENCE boot: ${fmtS(REFS)}, cpu/seed ${refCpu.toFixed(3)}`);

let tree = env.TREE ? JSON.parse(env.TREE) : null;
if (!tree) {
  // ---- 2. level 1
  const c0 = cpuNow();
  // a plain nominal run gives the length T of the run; candidates are NC1 points spread over [LO1*T, 0.97*T]
  const plain = await g.runPath([{ seed: 0, prof: PROFILE, nominal: true }]);
  const T = plain.vms, NC1 = +(env.NC1 || 12), LO1 = +(env.LO1 || 0.3);
  const grid = []; const HI1 = +(env.HI1 || 0.99);
  // GRID=log: geometric spacing (dense early), for programs whose diversity-relevant phase is a small early part of a long run
  for (let i = 0; i < NC1; i++) grid.push(Math.round(T * (env.GRID === "log" ? LO1 * Math.pow(HI1 / LO1, i / (NC1 - 1)) : LO1 + (HI1 - LO1) * i / (NC1 - 1))));
  say(`level 1: nominal run ends at ${T} vms (${plain.status}); candidates ${grid.join(",")}`);
  const full = `mid:vms:${grid.join(",")}`;
  const hb = await g.basePath([L0(full)], { keepAllMids: true }); // ends before the last point: fills the cache with every point it reached
  const reached = [...g.cache.keys()].length; tick("prefix", cpuNow() - c0);
  say(`level 1: nominal run took ${reached} snapshots (last at ${grid[reached - 1]} vms), cpu ${(cpuNow() - c0).toFixed(2)}`);
  const sched = (k) => `mid:vms:${grid.slice(0, k + 1).join(",")}`;
  let P1 = null;
  for (let k = reached - 1; k >= 0; k--) {
    const runs = [];
    for (let i = 0; i < PROBE; i++) { const r = await g.runPath([L0(sched(k)), { seed: 1001 + i, prof: PROFILE }]); tick("probe1", r.cpu); runs.push(rec("probe1", r, { cand: grid[k] })); }
    const S = summarize(runs), A = accept(S, REFS); const cpu = runs.reduce((t, r) => t + r.cpu, 0) / runs.length;
    say(`  P1 candidate vms ${grid[k]}: ${fmtS(S)}, cpu/seed ${cpu.toFixed(3)} -> ${A.ok ? "ACCEPT" : "reject: " + A.why.join("; ")}`);
    log({ phase: "cand1", at: grid[k], ok: A.ok, why: A.why, cpuSeed: cpu, S: { ...S, sigs: [...S.sigs] } });
    if (A.ok) { P1 = { k, at: sched(k), vms: grid[k], cpuSeed: cpu }; break; }
  }
  if (!P1) { say("WARNING: no level-1 fork point preserves the boot distribution; use boot mode"); log({ phase: "warn", what: "no P1" }); process.exit(2); }
  P1.head = [L0(P1.at)];
  g.drop((k) => !k.endsWith(P1.at + "|")); // keep only the chosen level-1 snapshot
  // refine between the accepted point and the first rejected one: chain a nominal continuation from P1 (cheap)
  const REFINE = +(env.REFINE ?? 3);
  if (REFINE && P1.k < reached - 1) {
    const lo = P1.vms, hi = grid[P1.k + 1];
    for (let i = REFINE; i >= 1; i--) {
      const t = Math.round(lo + (hi - lo) * i / (REFINE + 1));
      const head = [L0(P1.at), { seed: 0, prof: PROFILE, nominal: true, at: `mid:vms:${t}` }];
      const runs = [];
      for (let j = 0; j < PROBE; j++) { const r = await g.runPath([...head, { seed: 1001 + j, prof: PROFILE }]); tick("probe1", r.cpu); runs.push(rec("probe1", r, { cand: t, refine: 1 })); }
      const S = summarize(runs), A = accept(S, REFS); const cpu = runs.reduce((u, r) => u + r.cpu, 0) / runs.length;
      say(`  P1 refine vms ${t} (chained from ${lo}): ${fmtS(S)}, cpu/seed ${cpu.toFixed(3)} -> ${A.ok ? "ACCEPT" : "reject: " + A.why.join("; ")}`);
      log({ phase: "cand1", at: t, refine: 1, ok: A.ok, why: A.why, cpuSeed: cpu, S: { ...S, sigs: [...S.sigs] } });
      if (A.ok && cpu < P1.cpuSeed) { P1.head = head; P1.vms = t; P1.cpuSeed = cpu; break; }
      g.drop((k) => k.includes(`mid:vms:${t}|`));
    }
  }
  tree = { head: P1.head, P1vms: P1.vms, P2: null };
  // ---- 3. level 2
  if (L2) {
    // the level-1 probe leaves tell how much guest work is left after P1; sub-fork candidates are spread over it
    const p1runs = []; for (let i = 0; i < PROBE; i++) p1runs.push(await g.runPath([...P1.head, { seed: 1001 + i, prof: PROFILE }]));
    const rem = p1runs.map((r) => r.icEnd - r.icStart).sort((a, b) => a - b); const med = rem[rem.length >> 1];
    const LO2 = +(env.LO2 || 0.1), HI2 = +(env.HI2 || 0.8);
    const g2 = []; for (let i = 0; i < NSTEP2; i++) g2.push(Math.round(med * (LO2 + (HI2 - LO2) * i / Math.max(1, NSTEP2 - 1))));
    say(`level 2: guest instructions left after P1: min ${rem[0]} median ${med} max ${rem[rem.length - 1]}; candidates +${g2.join(",+")} (C=${C} children x M=${MM}, inherit=${INHERIT})`);
    let best = null;
    for (let k = g2.length - 1; k >= 0; k--) {
      const sch = `mid:ic:+${g2[k]}`; const runs = [];
      for (let c = 0; c < C; c++) {
        const s1 = 1101 + c; const head = [...P1.head, { seed: s1, prof: PROFILE, at: sch }];
        const hb = await g.basePath(head); tick("probe2", hb.cpu);
        if (!hb.base) { runs.push(rec("probe2", { ...hb.leaf, w: MM, own: 1 }, { cand: g2[k], own: 1 })); continue; }
        let first = true;
        for (let m = 1; m <= MM; m++) { const r = await g.runPath([...head, { seed: m, prof: PROFILE, ...(INHERIT ? { inherit: INHERIT } : {}) }]); if (first) { r.cpu += hb.cpu; first = false; } tick("probe2", r.cpu); runs.push(rec("probe2", r, { cand: g2[k] })); }
        g.drop((key) => key.includes(sch)); // one child snapshot alive at a time
      }
      const S = summarize(runs), A = accept(S, REFS); const cpu = runs.reduce((t, r) => t + r.cpu, 0) / runs.reduce((t, r) => t + (r.own ? MM : 1), 0);
      say(`  P2 candidate ic +${g2[k]}: ${fmtS(S)}, est. cpu/leaf ${cpu.toFixed(3)} (level 1: ${P1.cpuSeed.toFixed(3)}) -> ${A.ok ? "ACCEPT" : "reject: " + A.why.join("; ")}`);
      log({ phase: "cand2", at: g2[k], ok: A.ok, why: A.why, cpuLeaf: cpu, S: { ...S, sigs: [...S.sigs] } });
      if (A.ok && (!best || cpu < best.cpu)) best = { sch, d: g2[k], cpu };
    }
    if (best && best.cpu < 0.9 * P1.cpuSeed) { tree.P2 = best.sch; tree.P2ic = best.d; tree.M = MM; tree.inherit = INHERIT; tree.estCpu = best.cpu; }
    else say(`level 2: ${best ? `best accepted sub-fork point costs ${best.cpu.toFixed(3)}/leaf, not cheaper than level 1` : "no sub-fork point passes"}; single-level tree`);
  }
  say(`TREE ${JSON.stringify(tree)}  calibration cpu ${JSON.stringify(Object.fromEntries(Object.entries(phaseCpu).map(([k, v]) => [k, +v.toFixed(2)])))}`);
  log({ phase: "tree", tree, phaseCpu });
}

// ---- 4. production
async function produce(guest, label, n, seed0) {
  const runs = []; let cpu = 0; const t0 = cpuNow();
  guest.clear(); // the production prefix is rebuilt and charged here
  for (let s1 = seed0; runs.length < n; s1++) {
    if (!tree.P2) { const r = await guest.runPath([...tree.head, { seed: s1, prof: PROFILE }]); cpu += r.cpu; runs.push(rec(label, r)); continue; }
    const head = [...tree.head, { seed: s1, prof: PROFILE, at: tree.P2 }];
    const hb = await guest.basePath(head); cpu += hb.cpu;
    if (!hb.base) { runs.push(rec(label, { ...hb.leaf, w: tree.M, own: 1 }, { own: 1 })); continue; }
    for (let m = 1; m <= tree.M && runs.length < n; m++) { const r = await guest.runPath([...head, { seed: m, prof: PROFILE, ...(tree.inherit ? { inherit: tree.inherit } : {}) }]); cpu += r.cpu; runs.push(rec(label, r)); }
    guest.drop((key) => key.includes(tree.P2));
  }
  const total = cpuNow() - t0;
  return { runs, cpu: total, S: summarize(runs) };
}
if (N > 0) {
  const P = await produce(g, "prod", N, +(env.SEED_PROD || 2001));
  // the production leaves are a much larger sample than the probe: they are re-tested against the boot reference and
  // the verdict is printed (a probe of PROBE seeds can miss a partial collapse)
  const A = accept(P.S, REFS);
  say(`PRODUCTION buggy: ${P.runs.length} leaves, ${fmtS(P.S)}, cpu ${P.cpu.toFixed(2)} s (${(P.cpu / P.runs.length).toFixed(3)} s/leaf) vs boot ${refCpu.toFixed(3)} s/seed -> ${(refCpu * P.runs.length / P.cpu).toFixed(2)}x seeds/CPU-s; vs boot: ${A.ok ? "same distribution" : A.why.join("; ")}`);
  log({ phase: "prodsum", n: P.runs.length, cpu: P.cpu, refCpu, speedup: refCpu * P.runs.length / P.cpu, accept: A, S: { ...P.S, sigs: [...P.S.sigs] } });
  if (+env.REPLAY) {
    const pick = P.runs.filter((r) => !r.own).filter((_, i) => i % Math.max(1, Math.floor(P.runs.length / +env.REPLAY)) === 0).slice(0, +env.REPLAY);
    for (const r of pick) {
      const hs = []; for (let k = 0; k < 3; k++) { g.clear(); const x = await g.runPath(r.path); hs.push(x.hash); }
      say(`replay ${JSON.stringify(r.path.map((L) => L.seed))}: ${r.hash} -> ${hs.join(" ")} ${hs.every((h) => h === r.hash) ? "OK" : "MISMATCH"}`);
      log({ phase: "replay", path: r.path, hash: r.hash, replays: hs, ok: hs.every((h) => h === r.hash) });
    }
  }
}
if (env.FIXED) {
  const gf = new Guest({ initrd: env.FIXED, args, mem: +(env.MEM || 256) });
  const nf = +(env.FIXEDN || N);
  const P = await produce(gf, "fixed", nf, +(env.SEED_PROD || 2001));
  say(`PRODUCTION fixed (${env.FIXED}): ${P.runs.length} leaves, ${fmtS(P.S)}, cpu ${P.cpu.toFixed(2)} s`);
  log({ phase: "fixedsum", n: P.runs.length, cpu: P.cpu, S: { ...P.S, sigs: [...P.S.sigs] } });
}
process.exit(0);
