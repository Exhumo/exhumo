// sigsearch.mjs: SIGNATURE-DIRECTED search over clock-profile knobs + seed (engine3, part B).
//
//   node sigsearch.mjs <buggy initrd> -- <prog args...>
//
// Knobs (searched in a box, log scale where noted): NSI (ns per guest instruction, log), EPS (ms per clock read, log),
// SYSCOST_SCALE (calibrated per-syscall cost x scale, log; below 10^-1.5 = off), CHAOS (probability of a bounded clock
// jump per read) with JUMP ms (log). NSPREAD is 1: the search itself supplies the speed diversity.
// Every run shares one prefix snapshot (AT, default the program's first output line) taken under the explore profile;
// the searched profile applies from the restore on, so a candidate costs one restore plus its own run.
// Reward of a run: 1 for the exact reported stack (function-name oracle, ORACLE=<file>), 0.25 for the same panic message
// with another stack, plus a small family-novelty term 0.1*(1 - share of the run's failure family among all runs so far),
// which steers away from a dominant sibling attractor. Score of a profile = mean reward / mean CPU-seconds per run.
// Search: cross-entropy / CMA-style. Each generation samples LAMBDA profiles from a diagonal Gaussian, runs K seeds
// each, refits the Gaussian on the ELITE best scores (with a floor on sigma); BANDIT runs per generation re-test the best
// profiles so far (Thompson sampling on Beta(1+exact, 1+runs-exact) / cpu).
// Stops at the first exact match unless UNTIL=<n matches> or BUDGET=<cpu s>.  OUT=<jsonl> logs every run.
import { appendFileSync, writeFileSync, readFileSync } from "node:fs";
import { Guest, prof, profKey, fnOracle, cpuNow } from "./core3.mjs";
const env = process.env;
const argv = process.argv.slice(2), dd = argv.indexOf("--");
const [initrd] = argv.slice(0, dd); const args = argv.slice(dd + 1);
const ORC = fnOracle(env.ORACLE);
const target = readFileSync(env.ORACLE, "utf8").split("\n")[0].trim();
const AT = env.AT || "out:start ", LAMBDA = +(env.LAMBDA || 6), K = +(env.K || 2), ELITE = +(env.ELITE || 2), BANDIT = +(env.BANDIT || 2);
const UNTIL = +(env.UNTIL || 1), BUDGET = +(env.BUDGET || 1e9), SEED0 = +(env.SEED0 || 1);
const OUT = env.OUT || "sigsearch.jsonl"; writeFileSync(OUT, "");
const log = (o) => appendFileSync(OUT, JSON.stringify(o) + "\n");
const say = (...a) => console.error("[sig]", ...a);
// box: [lo, hi] per dimension
const DIMS = [["lnsi", -1.5, 2.0], ["leps", -4.3, -1.3], ["lscale", -2, 3], ["chaos", 0, +(env.CHAOSMAX || 0.1)], ["ljump", 0, 1.3]];
let mu = DIMS.map(([, lo, hi]) => (lo + hi) / 2), sd = DIMS.map(([, lo, hi]) => (hi - lo) / 3);
if (env.MU) mu = JSON.parse(env.MU);
const clamp = (x, i) => Math.min(DIMS[i][2], Math.max(DIMS[i][1], x));
let rs = +(env.RSEED || 12345) >>> 0; const rnd = () => { rs ^= rs << 13; rs >>>= 0; rs ^= rs >>> 17; rs ^= rs << 5; rs >>>= 0; return rs / 4294967296; };
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
const toProf = (x) => {
  const p = { base: "explore", nsi: +(10 ** x[0]).toPrecision(3), nspread: 1, eps: +(10 ** x[1]).toPrecision(3), chaos: +x[3].toFixed(3), jump: +(10 ** x[4]).toPrecision(3), jmode: "raw" };
  if (x[2] > -1.5) { p.syscost = "cal"; p.scale = +(10 ** x[2]).toPrecision(3); } else { p.syscost = "0"; p.scale = 1; }
  if (p.chaos < 0.002) p.chaos = 0;
  return prof(p);
};
const g = new Guest({ initrd, args, mem: +(env.MEM || 256) });
g.icMax = +(env.ICMAX || 4e8); // a profile so fast that the program's sleeps cost billions of guest instructions ends as TOUT
const PRE = prof("explore");
const head = [{ seed: 0, prof: PRE, nominal: true, at: AT }];
const fam = new Map(); let nRuns = 0;
const arms = new Map(); // profKey -> {p, x, runs, exact, msg, cpu, reward}
let seed = SEED0, matches = [], spent = 0; const t0 = cpuNow();
const targetMsg = "panic: " + (target.replace(/^panic: /, ""));
async function evalProfile(x, p, k, tag) {
  const key = profKey(p); const a = arms.get(key) ?? { p, x, runs: 0, exact: 0, msg: 0, cpu: 0, reward: 0 }; arms.set(key, a);
  for (let i = 0; i < k; i++) {
    const s = seed++;
    const r = await g.runPath([...head, { seed: s, prof: p }]);
    const exact = ORC(r.full), msg = !exact && r.full.includes(targetMsg);
    const f = exact ? "TARGET" : r.sig; fam.set(f, (fam.get(f) || 0) + 1); nRuns++;
    const novelty = 1 - (fam.get(f) - 1) / Math.max(1, nRuns - 1);
    const rew = (exact ? 1 : msg ? 0.25 : 0) + 0.1 * novelty;
    a.runs++; a.exact += exact ? 1 : 0; a.msg += msg ? 1 : 0; a.cpu += r.cpu; a.reward += rew; spent = cpuNow() - t0;
    const o = { tag, seed: s, prof: p, key, path: r.path, status: r.status, exact, hash: r.hash, sig: r.sig, cpu: +r.cpu.toFixed(3), vms: r.vms, spent: +spent.toFixed(2) };
    log(o);
    if (exact) { matches.push(o); say(`EXACT MATCH #${matches.length}: seed ${s} ${key} hash ${r.hash} after ${spent.toFixed(1)} CPU-s, ${nRuns} runs`); }
    if (matches.length >= UNTIL || spent > BUDGET) return true;
  }
  return false;
}
const score = (a) => (a.reward / a.runs) / (a.cpu / a.runs);
let gen = 0, done = false;
say(`prefix at ${AT}; box ${JSON.stringify(DIMS)}`);
while (!done) {
  gen++;
  const pop = [];
  const lam = matches.length ? +(env.LAMBDA_HIT || LAMBDA) : LAMBDA;
  for (let i = 0; i < lam; i++) { const x = mu.map((m, d) => clamp(m + sd[d] * gauss(), d)); pop.push({ x, p: toProf(x) }); }
  for (const c of pop) if ((done = await evalProfile(c.x, c.p, K, `g${gen}`))) break;
  if (done) break;
  // bandit: Thompson on the best arms
  const cand = [...arms.values()].filter((a) => a.runs >= 1);
  const nb = matches.length ? +(env.BANDIT_HIT || BANDIT) : BANDIT; // exploit harder once the target has been seen
  for (let b = 0; b < nb && cand.length; b++) {
    const th = (a) => { // Beta(1+exact+0.25*msg, 1+runs) sample approx via mean + noise / cpu
      const al = 1 + a.exact + 0.25 * a.msg, be = 1 + a.runs - a.exact; const m = al / (al + be), v = (al * be) / ((al + be) ** 2 * (al + be + 1));
      return Math.max(1e-4, m + Math.sqrt(v) * gauss()) / (a.cpu / a.runs);
    };
    const draws = cand.map((a) => [th(a), a]); const best = draws.reduce((u, v) => (v[0] > u[0] ? v : u))[1];
    if ((done = await evalProfile(best.x, best.p, 1, `bandit${gen}`))) break;
  }
  if (done) break;
  const ranked = [...arms.values()].sort((u, v) => score(v) - score(u)).slice(0, ELITE);
  mu = DIMS.map((_, d) => ranked.reduce((t, a) => t + a.x[d], 0) / ranked.length);
  sd = DIMS.map(([, lo, hi], d) => Math.max((hi - lo) / 12, Math.sqrt(ranked.reduce((t, a) => t + (a.x[d] - mu[d]) ** 2, 0) / ranked.length) * 1.3, sd[d] * 0.85));
  say(`gen ${gen}: ${nRuns} runs, ${spent.toFixed(1)} CPU-s, families ${[...fam].map(([k, v]) => `${v}x ${k.slice(0, 50)}`).join(" | ")}; elite ${ranked.map((a) => `${profKey(a.p)} score ${score(a).toFixed(3)}`).join(" ; ")}`);
  log({ gen, mu, sd, spent, runs: nRuns, fam: [...fam] });
}
say(`DONE: ${matches.length} exact matches, ${nRuns} runs, ${spent.toFixed(1)} CPU-s (incl. prefix)`);
log({ done: 1, matches, runs: nRuns, spent, arms: [...arms.values()].map((a) => ({ key: profKey(a.p), p: a.p, runs: a.runs, exact: a.exact, msg: a.msg, cpu: +a.cpu.toFixed(2) })) });
process.exit(0);
