// stats.mjs: small exact tests used to decide whether a fork point preserves the boot distribution.
const lf = (() => { const c = [0]; return (n) => { for (let i = c.length; i <= n; i++) c[i] = c[i - 1] + Math.log(i); return c[n]; }; })();
// two-sided Fisher exact test on [[a, b], [c, d]]
export function fisher(a, b, c, d) {
  const n = a + b + c + d, r1 = a + b, c1 = a + c;
  const p = (x) => Math.exp(lf(r1) + lf(n - r1) + lf(c1) + lf(n - c1) - lf(n) - lf(x) - lf(r1 - x) - lf(c1 - x) - lf(n - r1 - c1 + x));
  const p0 = p(a); let s = 0;
  for (let x = Math.max(0, c1 + r1 - n); x <= Math.min(r1, c1); x++) { const px = p(x); if (px <= p0 * (1 + 1e-9)) s += px; }
  return Math.min(1, s);
}
// summary of a set of (weighted) runs: {n, w, fail, failW, distinct, dupFrac, sigs: Map(sig -> weight)}
export function summarize(runs) {
  const w = runs.reduce((t, r) => t + (r.w ?? 1), 0);
  const failW = runs.reduce((t, r) => t + (r.status !== "ok" ? r.w ?? 1 : 0), 0);
  const hashes = new Set(runs.map((r) => r.hash));
  const sigs = new Map(); for (const r of runs) sigs.set(r.sig, (sigs.get(r.sig) || 0) + (r.w ?? 1));
  // diversity is measured on FAILING runs when there are enough of them: a passing Go test prints ~1 bit of entropy
  // (its duration), so identical PASS outputs are not identical executions; identical failure outputs nearly are.
  const fr = runs.filter((r) => r.status !== "ok" && !r.own), fh = new Set(fr.map((r) => r.hash));
  const useFail = fr.length >= 3;
  return { n: runs.length, w, fail: runs.filter((r) => r.status !== "ok").length, failW, rate: failW / w, distinct: hashes.size, distinctAll: hashes.size / runs.length,
    nFail: fr.length, distinctFail: fh.size, distinctFrac: useFail ? fh.size / fr.length : hashes.size / runs.length, sigs };
}
// accept a candidate distribution `p` against the boot reference `r`:
//  - fail rate: Fisher p >= alpha (weights rounded to counts)
//  - diversity: distinct-hash fraction >= reference fraction - slack (collapse detector: late forks repeat hashes)
//  - signatures: every family with weight >= 2 in either set passes Fisher p >= alpha (family vs rest)
export function accept(p, r, { alpha = 0.05, slack = 0.12 } = {}) {
  const why = [];
  const pf = Math.round(p.failW), pn = Math.round(p.w), rf = r.fail, rn = r.n;
  const pfail = fisher(pf, pn - pf, rf, rn - rf);
  if (pfail < alpha) why.push(`fail rate ${pf}/${pn} vs boot ${rf}/${rn} (Fisher p=${pfail.toFixed(3)})`);
  if (p.distinctFrac < r.distinctFrac - slack) why.push(`distinct failure hashes ${p.distinctFail}/${p.nFail} vs boot ${r.distinctFail}/${r.nFail}`);
  const fams = new Set([...p.sigs.keys(), ...r.sigs.keys()]);
  for (const f of fams) {
    const a = Math.round(p.sigs.get(f) || 0), c = r.sigs.get(f) || 0;
    if (a + c < 2) continue;
    const q = fisher(a, pn - a, c, rn - c);
    if (q < alpha) why.push(`signature "${f.slice(0, 60)}" ${a}/${pn} vs boot ${c}/${rn} (p=${q.toFixed(3)})`);
  }
  return { ok: !why.length, why, pfail };
}
