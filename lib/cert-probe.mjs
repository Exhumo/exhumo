// Schedule probe for `exhumo certify` and `exhumo verify-fix`: when the buggy image fails too rarely for a fix to be
// shown within the run budget, a few alternative schedules are tried on the buggy image with a small budget. If one
// fails much more often, the certificate (or fix check) uses that schedule, records the probe, and says so.
//
// The statistics do not change. The probe only picks a schedule: its seeds (PROBE_FIRST..) are disjoint from every
// seed a certificate or fix check runs, and its counts are never used as the buggy failure rate. Under the chosen
// schedule the buggy image runs the usual planned seeds again, and those fresh runs are the buggy side of the claim
// (and of P(luck)). Picking the best of a few schedules on probe seeds therefore does not bias the estimate the claim
// rests on; a certificate made after a probe is checked by check-cert exactly like any other.
import { join } from "node:path";
import { runSeeds, readResults } from "./hunt.mjs";

/** the alternative schedules, in order; each is a set of CLI schedule options (same names as hunt/certify) */
export const PROBES = [
  { id: "smp2", flags: "--smp 2", opts: { smp: "2" } },
  { id: "explore-pp", flags: "--clock explore --pp p=0.1,qmax=5000,jump=4", opts: { clock: "explore", pp: "p=0.1,qmax=5000,jump=4" } },
  // sick CI machine (lib/sick.mjs): timing bugs with a fixed budget that only an overloaded runner breaks
  { id: "sick-gentle", flags: "--sick gentle", opts: { sick: "gentle" } },
  { id: "explore-sick-gentle", flags: "--clock explore --sick gentle", opts: { clock: "explore", sick: "gentle" } },
];
export const PROBE_SEEDS = 10; // runs per alternative schedule
export const PROBE_FIRST = 900001; // probe seeds: far from the planned (1..), fresh (top+1..) and verify-fix seed ranges
/** CLI options that define a schedule: when the user gave any, the schedule is theirs and nothing is probed */
export const SCHED_KEYS = ["at", "clock", "pp", "smp", "sick", "park-every", "chaos", "jump", "step", "jitter"];
export const userChoseSchedule = (o) => SCHED_KEYS.some((k) => o[k] !== undefined);
/** --probe off (or false/no/0) turns the probe off */
export const probeOn = (o) => !["off", "false", "no", "0"].includes(String(o.probe ?? "on").toLowerCase()) && o.probe !== false;
/** a probe raises the rate "much" when it fails at least 30% of its runs and at least 3x the default schedule's rate */
export const MIN_PROBE_RATE = 0.3, MIN_PROBE_GAIN = 3;

/**
 * probeSchedules({ initrd, args, ho, oracle, match, base: { k, n }, outDir, say }) ->
 *   { seeds: "900001..900010", baseline: { failing, runs, rate }, tried: [{ id, flags, params, runs, failing, rate, error? }], chosen: tried entry | null }
 * ho: the schedule options of the default run (mem, jobs, tmo... are kept; schedule keys are replaced by each probe's)
 */
export async function probeSchedules({ initrd, args, ho, oracle = null, match = null, base, outDir, say = () => {}, probes = PROBES, n = PROBE_SEEDS }) {
  const seeds = Array.from({ length: n }, (_, i) => PROBE_FIRST + i);
  const fails = (r) => ((oracle || match) ? !!r.match : r.status !== "ok");
  const keep = Object.fromEntries(Object.entries(ho || {}).filter(([k]) => !SCHED_KEYS.includes(k) && k !== "zero-free"));
  const tried = [];
  for (const p of probes) {
    try {
      const s = await runSeeds({ ...keep, ...p.opts, initrd, args, seeds, oracle, match, outDir: join(outDir, p.id) });
      const rs = readResults(s.results).filter((r) => !r.rep);
      const k = rs.filter(fails).length;
      tried.push({ id: p.id, flags: p.flags, opts: p.opts, params: s.params, runs: rs.length, failing: k, rate: rs.length ? +(k / rs.length).toFixed(3) : 0, complete: !!s.complete });
      say(`[probe] ${p.flags}: buggy image fails ${k}/${rs.length} probe seeds`);
    } catch (e) {
      tried.push({ id: p.id, flags: p.flags, opts: p.opts, runs: 0, failing: 0, rate: 0, complete: false, error: String(e.message || e).split("\n")[0].slice(0, 200) });
      say(`[probe] ${p.flags}: not run (${String(e.message || e).split("\n")[0]})`);
    }
  }
  const baseRate = base?.n ? base.k / base.n : 0;
  const good = tried.filter((t) => t.complete && t.runs >= n && t.rate >= MIN_PROBE_RATE && t.rate >= MIN_PROBE_GAIN * baseRate).sort((a, b) => b.rate - a.rate);
  return { seeds: `${seeds[0]}..${seeds.at(-1)}`, baseline: { failing: base?.k ?? 0, runs: base?.n ?? 0, rate: +baseRate.toFixed(3) }, tried, chosen: good[0] || null,
    rule: `a probe is chosen when it fails >= ${MIN_PROBE_RATE * 100}% of its ${n} runs and >= ${MIN_PROBE_GAIN}x the default schedule's rate; its seeds are not used in the claim` };
}
/** "--smp 2: 6/10, --clock explore --pp ...: 1/10" */
export const probeLine = (pr) => pr.tried.map((t) => `${t.flags}: ${t.error ? "not run" : `${t.failing}/${t.runs}`}`).join(", ");
/** the record kept in a certificate or verify.json (no local paths) */
export const probeRecord = (pr, why, after) => ({
  why, seeds: pr.seeds, rule: pr.rule, baseline: pr.baseline,
  tried: pr.tried.map((t) => ({ flags: t.flags, runs: t.runs, failing: t.failing, ...(t.params ? { params: t.params } : {}), ...(t.error ? { error: t.error } : {}) })),
  chosen: pr.chosen ? pr.chosen.flags : null, ...(after ? { after } : {}),
});
