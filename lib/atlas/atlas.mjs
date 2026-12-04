// Crash Atlas: load + lookup. Pure Node, no dependencies; the same module backs the CLI, the eval and the
// proposed `exhumo atlas lookup` / MCP `atlas_lookup` tool.
//   const atlas = loadAtlas([publicDir, teamDir...], { visibility })   // overlays: public atlas + private team atlas
//   atlas.lookup(rawText, { k: 5 }) -> { query, verdict, matches:[{id, score, parts, title, library, replay, prior, ...}] }
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { normalize } from "./normalize.mjs";
import { buildPrior } from "./prior.mjs";

export const THRESH = { known: 0.62, related: 0.4 };   // tuned on eval/ (see eval/report.json); score in [0,1]

const STOP = new Set("the a an and or of in on to is it for with by at from as be this that when after before then panic error runtime goroutine func go main n sometimes crashes crash using uses used app in production".split(" "));
export function tokens(s) {
  return (s || "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1 && !STOP.has(t) && !/^\d+$/.test(t));
}
const funcName = (k) => k.split(".").slice(-2).join(".");     // "Type.method" / "pkg.func" without the package

function chainSim(a, b) {
  if (!a.length || !b.length) return 0;
  const one = (x, y) => {
    let num = 0, den = 0; const ys = new Set(y), yf = new Set(y.map(funcName));
    x.slice(0, 8).forEach((k, i) => { const w = 1 / (1 + 0.5 * i); den += w; num += w * (ys.has(k) ? 1 : yf.has(funcName(k)) ? 0.6 : 0); });
    return num / den;
  };
  return 0.5 * one(a, b) + 0.5 * one(b, a);
}
function goroutineSim(q, s) {
  const G = (x) => x.goroutines?.length ? x.goroutines : (x.frames?.length ? [{ state: "", frames: x.frames }] : []);
  const gq = G(q), gs = G(s); if (!gq.length || !gs.length) return 0;
  if (gq.length === 1 && gs.length === 1) return chainSim(gq[0].frames, gs[0].frames);
  // multi-goroutine (leaks, deadlocks, races): best-match each chain both ways, state agreement adds a little
  const best = (A, B) => A.reduce((acc, g) => acc + Math.max(...B.map((h) => 0.9 * chainSim(g.frames, h.frames) + (g.state && g.state === h.state ? 0.1 : 0))), 0) / A.length;
  // partial evidence (fewer goroutines pasted than recorded) should not be punished for what it does not show
  const w = gq.length < gs.length ? 0.75 : 0.5;
  return Math.min(1, w * best(gq, gs) + (1 - w) * best(gs, gq));
}
const CANON = /^(panic: |fatal error: |goleak: )/;
function msgSim(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  // two different Go runtime panics ("send on closed channel" vs "close of closed channel") are different bugs
  if (CANON.test(a) && CANON.test(b)) return a.startsWith(b) || b.startsWith(a) ? 0.8 : 0.1;
  const ta = new Set(tokens(a)), tb = new Set(tokens(b)); if (!ta.size || !tb.size) return 0;
  let i = 0; for (const t of ta) if (tb.has(t)) i++;
  return i / (ta.size + tb.size - i);
}

export function loadAtlas(dirs, { visibility = ["public", "embargoed", "embargoed-security", "private"] } = {}) {
  const fams = [], obs = [];
  for (const d of [].concat(dirs)) {
    const ff = join(d, "families.jsonl"), of = join(d, "obs.jsonl");
    if (existsSync(ff)) for (const l of readFileSync(ff, "utf8").split("\n")) if (l) { const f = JSON.parse(l); if (visibility.includes(f.visibility)) fams.push({ ...f, _atlas: d }); }
    if (existsSync(of)) for (const l of readFileSync(of, "utf8").split("\n")) if (l) obs.push(JSON.parse(l));
  }
  // TF-IDF over a text document per family (title, messages, frame names, test names, incident text)
  const docs = fams.map((f) => tokens([f.title, f.library?.module, ...f.sigs.flatMap((s) => [s.msgClass, ...(s.frames || []), ...(s.goroutines || []).flatMap((g) => g.frames), ...(s.tests || [])])].join(" ")));
  const df = new Map(); for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) || 0) + 1);
  const N = docs.length, idf = (t) => Math.log((N + 1) / ((df.get(t) || 0) + 1)) + 1;
  const vec = (toks) => { const v = new Map(); for (const t of toks) v.set(t, (v.get(t) || 0) + 1); let n = 0; for (const [t, c] of v) { const w = (1 + Math.log(c)) * idf(t); v.set(t, w); n += w * w; } return { v, n: Math.sqrt(n) || 1 }; };
  const fv = docs.map(vec);
  const cos = (a, b) => { let s = 0; for (const [t, w] of a.v) { const x = b.v.get(t); if (x) s += w * x; } return s / (a.n * b.n); };
  const byFam = new Map(); for (const o of obs) if (o.fam) { if (!byFam.has(o.fam)) byFam.set(o.fam, []); byFam.get(o.fam).push(o); }

  function scoreFamily(q, qv, f, i) {
    let best = { s: 0 };
    const text = cos(qv, fv[i]);
    for (const s of f.sigs) {
      const m = Math.max(msgSim(q.msgClass, s.msgClass), 0);
      const hasQ = (q.goroutines?.length || q.frames?.length) > 0, hasS = (s.goroutines?.length || s.frames?.length) > 0;
      const fr = hasQ && hasS ? goroutineSim(q, s) : 0;
      const mods = q.modules?.length && s.modules?.length ? (q.modules.filter((x) => s.modules.includes(x)).length / new Set([...q.modules, ...s.modules]).size) : 0;
      const test = (q.tests || []).some((t) => (s.tests || []).includes(t)) ? 1 : 0;
      let sc;
      if (q.lang === "text") {
        // prose: identifiers are a bag, not a chain -> fraction of the query's identifiers found in the signature
        const parts = new Set((s.goroutines?.length ? s.goroutines.flatMap((g) => g.frames) : s.frames || []).flatMap((k) => k.split(".")).map((x) => x.toLowerCase()));
        const ids = [...new Set([...(q.frames || []).map((k) => k.split(".").filter((x) => x !== "*" && x !== "func").pop()), ...(q.words || []), ...(q.tests || [])].filter(Boolean).map((x) => x.toLowerCase()))];
        const hit = ids.filter((x) => parts.has(x)).length; const idf2 = hasS ? Math.min(1, hit / Math.min(Math.max(ids.length, 1), 3)) : 0;
        sc = hasS ? 0.35 * m + 0.35 * idf2 + 0.3 * text : 0.5 * m + 0.5 * text;
        if (test) sc = Math.max(sc, 0.6 + 0.4 * m);
        if (sc > best.s) best = { s: sc, parts: { msg: +m.toFixed(3), ids: +idf2.toFixed(3), tfidf: +text.toFixed(3), test }, sig: s.sigId };
        continue;
      }
      if (hasQ && hasS) sc = 0.22 * m + 0.6 * fr + 0.05 * mods + 0.13 * text;
      else sc = 0.5 * m + 0.5 * text;
      sc = Math.max(sc, test ? 0.55 + 0.45 * Math.max(m, fr) : 0);
      if (sc > best.s) best = { s: sc, parts: { msg: +m.toFixed(3), frames: +fr.toFixed(3), modules: +mods.toFixed(3), tfidf: +text.toFixed(3), test }, sig: s.sigId };
    }
    return best;
  }

  function priorFor(f) {
    const mine = byFam.get(f.id) || [];
    const space = mine.find((o) => o.space)?.space;
    if (space) {
      const spf = [f._atlas, ...[].concat(dirs)].map((d) => join(d, "spaces", `${space}.json`)).find((p) => existsSync(p));
      if (!spf) return { kind: "scenario-knobs", space, note: "scenario space definition not in this atlas" };
      const sp = JSON.parse(readFileSync(spf, "utf8"));
      const all = obs.filter((o) => o.space === space && o.version === mine.find((x) => x.space).version).map((o) => ({ knobs: o.knobs, hit: o.fam === f.id, clock: o.clock }));
      const p = buildPrior(all, sp);
      return { kind: "scenario-knobs", space, from: `${p.hits}/${p.n} runs on ${mine[0].version}`, exemplars: p.exemplars.slice(0, 4).map((e) => e.cfg), marginals: p.marg, clock: p.clock };
    }
    if (f.clockProfile && Object.keys(f.clockProfile).length) {
      const modes = Object.entries(f.clockProfile).map(([m, x]) => ({ mode: m, chaos: x.chaos, jump: x.jump, rate: x.runs ? x.fails / x.runs : 0, fails: x.fails, runs: x.runs })).sort((a, b) => b.rate - a.rate);
      return { kind: "clock-profile", modes };
    }
    if (f.kind === "crash-consistency") return { kind: "crash-states", states: f.replays.map((r) => ({ target: r.target, crashState: r.crashState, workload: r.workload })) };
    if (f.scenario) return { kind: "harness-args", ...f.scenario };
    return null;
  }

  function lookup(text, { k = 5, withPrior = true } = {}) {
    const t0 = performance.now();
    const q = normalize(text);
    const qv = vec(tokens([text.slice(0, 4000), q.msgClass, ...q.frames, ...(q.goroutines || []).flatMap((g) => g.frames)].join(" ")));
    const scored = fams.map((f, i) => ({ f, ...scoreFamily(q, qv, f, i) })).sort((a, b) => b.s - a.s).slice(0, k);
    const top = scored[0];
    const verdict = !top || top.s < THRESH.related ? "new family" : top.s < THRESH.known ? "new family (related to known families)" : "known family";
    const matches = scored.map(({ f, s, parts, sig }) => ({
      id: f.id, score: +s.toFixed(3), parts, sig, title: f.title, visibility: f.visibility, status: f.status,
      library: f.library, issue: f.issue, replay: f.replays?.[0], fixCheck: f.fixCheck, siblings: f.siblings, bisect: f.bisect,
      prior: withPrior && s >= THRESH.related ? priorFor(f) : undefined }));
    return { query: { lang: q.lang, kind: q.kind, msgClass: q.msgClass, frames: q.frames.slice(0, 8), goroutines: q.goroutines.length, versions: q.versions }, verdict, matches, ms: +(performance.now() - t0).toFixed(2) };
  }
  return { fams, obs, lookup, priorFor, size: { families: fams.length, signatures: fams.reduce((a, f) => a + f.sigs.filter((s) => s.sigId).length, 0), obs: obs.length } };
}
