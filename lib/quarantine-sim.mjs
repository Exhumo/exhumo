// Quarantine lane, measurement: replays the lane's own policy (allocate + record from quarantine-state.mjs) over
// measured per-seed outcomes, to answer "how many flaky tests does a budget of B seeds a day catch in N days?" and
// "does rotation + accumulation beat one big hunt of the same total budget?".
//
// Input: matrices[test][schedule] = { seeds: [seed...], fail: Set(seed) } measured by real hunts (seeds 1..K).
// The deterministic answer (the lane hands out seeds 1, 2, 3 ... in this order) is reported along with the exact
// probability over seed orders (hypergeometric: the seeds of a schedule are exchangeable), so one lucky low seed
// does not decide the table.
import * as Q from "./quarantine-state.mjs";

const lnC = (() => { const memo = [0]; const lf = (n) => { for (let i = memo.length; i <= n; i++) memo[i] = memo[i - 1] + Math.log(i); return memo[n]; }; return (n, k) => (k < 0 || k > n ? -Infinity : lf(n) - lf(k) - lf(n - k)); })();
/** P(no failing seed among m drawn without replacement from K seeds of which h fail) */
export const pMiss = (K, h, m) => (m >= K ? (h ? 0 : 1) : h === 0 ? 1 : m <= 0 ? 1 : Math.exp(lnC(K - h, m) - lnC(K, m)));

/** Simulate `days` runs of `perDay` seeds over the tests (all start hunting on day 1). */
export function simulate(matrices, { perDay, days, schedules = null, minChunk = 4, keepHunting = false } = {}) {
  const st = Q.emptyState("sim", 0);
  const tests = Object.keys(matrices);
  for (const k of tests) st.tests[k] = { key: k, lang: "go", name: k, listed: true, status: "hunting", sources: ["sim"], schedules: {}, captures: [] };
  const caughtDay = {}; const drawn = Object.fromEntries(tests.map((k) => [k, {}]));
  let capped = 0;
  for (let d = 1; d <= days; d++) {
    const now = d * 86400e3;
    const plan = Q.allocate(st, perDay, { minChunk, only: schedules, skip: (t, name) => { const M = matrices[t.key][name]; return !M || (t.schedules[name]?.next || 1) > M.seeds.length; } });
    for (const a of plan) {
      const M = matrices[a.key][a.schedule]; const known = new Set(M.seeds);
      const rows = a.seeds.filter((s) => known.has(s)).map((seed) => ({ seed, status: M.fail.has(seed) ? "FAIL" : "ok", hash: "h" + seed }));
      capped += a.seeds.length - rows.length;   // a chunk that runs past the measured seeds: those seeds are not counted as run
      Q.record(st, a.key, a.schedule, a.seeds, rows, { now });
      if (keepHunting) st.tests[a.key].status = "hunting";
      const c = st.tests[a.key].schedules[a.schedule]; c.lost = c.lost.filter((l) => known.has(l.seed));
      drawn[a.key][a.schedule] = (drawn[a.key][a.schedule] || 0) + rows.length;
    }
    for (const k of tests) if (caughtDay[k] == null && st.tests[k].captures.length) caughtDay[k] = d;
  }
  // exact probability of a capture with the same per-schedule draw counts, over orders of the measured seeds (with
  // keepHunting the draws are those of a test that is never caught: the budget it would get)
  const pCatch = Object.fromEntries(tests.map((k) => [k, 1 - Object.entries(drawn[k]).reduce((p, [s, m]) => { const M = matrices[k][s]; return p * pMiss(M.seeds.length, M.fail.size, m); }, 1)]));
  return { caughtDay, pCatch, drawn, capped, seeds: Object.values(drawn).reduce((a, x) => a + Object.values(x).reduce((b, y) => b + y, 0), 0) };
}

/** One hunt of `total` seeds on one schedule per test (the "big hunt" baseline), same exact probability. */
export function bigHunt(matrices, { total, schedule = "default" }) {
  return Object.fromEntries(Object.entries(matrices).map(([k, ms]) => { const M = ms[schedule]; if (!M) return [k, { p: 0, caught: false, m: 0 }]; const m = Math.min(total, M.seeds.length); return [k, { p: 1 - pMiss(M.seeds.length, M.fail.size, m), caught: M.seeds.slice(0, m).some((s) => M.fail.has(s)), m }]; }));
}
