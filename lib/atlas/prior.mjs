// Search prior from the atlas: for a matched family, which scenario knobs and clock profile reproduced it.
//   buildPrior(obs, space) -> { exemplars:[{cfg, hits}], marg:{knob:{value:p}}, clock:{chaos,jump,...}, n, hits }
//   planConfigs(prior, space, n, rng) -> ordered list of configs to try: exemplars first (most hits first),
//   then samples from the factorized posterior (without replacement).
// obs: [{knobs:{k:v}, hit:bool, clock:{...}}] for runs in the same scenario space (hits = runs that matched the
// family; non-hits are the negatives that make the per-value rates meaningful).
export function buildPrior(obs, space, alpha = 0.5) {
  const marg = {}, ex = new Map(); let hits = 0; const clocks = new Map();
  for (const k of space.knobs) {
    marg[k.name] = {};
    for (const v of k.values) {
      const o = obs.filter((r) => r.knobs[k.name] === v), h = o.filter((r) => r.hit).length;
      marg[k.name][v] = (h + alpha) / (o.length + 2 * alpha);
    }
    const z = Object.values(marg[k.name]).reduce((a, b) => a + b, 0);
    for (const v in marg[k.name]) marg[k.name][v] = +(marg[k.name][v] / z).toFixed(4);
  }
  for (const r of obs) if (r.hit) {
    hits++; const key = space.knobs.map((k) => r.knobs[k.name]).join("|");
    ex.set(key, { cfg: r.knobs, hits: (ex.get(key)?.hits || 0) + 1 });
    const ck = JSON.stringify(r.clock || {}); clocks.set(ck, (clocks.get(ck) || 0) + 1);
  }
  const clock = clocks.size ? JSON.parse([...clocks].sort((a, b) => b[1] - a[1])[0][0]) : {};
  return { exemplars: [...ex.values()].sort((a, b) => b.hits - a.hits), marg, clock, n: obs.length, hits };
}

export function mulberry(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

export function allConfigs(space) {
  let out = [{}];
  for (const k of space.knobs) out = out.flatMap((c) => k.values.map((v) => ({ ...c, [k.name]: v })));
  return out;
}
const keyOf = (space, c) => space.knobs.map((k) => c[k.name]).join("|");

export function planConfigs(prior, space, n, rng, { exemplarsFirst = true, sharpen = 2 } = {}) {
  const seen = new Set(), plan = [];
  if (exemplarsFirst) for (const e of prior.exemplars) { const k = keyOf(space, e.cfg); if (!seen.has(k)) { seen.add(k); plan.push(e.cfg); } if (plan.length >= n) return plan; }
  // weighted sampling without replacement over the full grid, weight = prod_k marg[k][v]^sharpen
  const grid = allConfigs(space).filter((c) => !seen.has(keyOf(space, c)));
  const w = grid.map((c) => space.knobs.reduce((p, k) => p * Math.pow(prior.marg[k.name][c[k.name]], sharpen), 1));
  // Efraimidis-Spirakis keys: u^(1/w), take the largest
  const keyed = grid.map((c, i) => [Math.pow(rng(), 1 / w[i]), c]).sort((a, b) => b[0] - a[0]);
  for (const [, c] of keyed) { plan.push(c); if (plan.length >= n) break; }
  return plan;
}

export function uniformConfigs(space, n, rng) {
  const g = allConfigs(space);
  for (let i = g.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [g[i], g[j]] = [g[j], g[i]]; }
  return g.slice(0, n);
}
