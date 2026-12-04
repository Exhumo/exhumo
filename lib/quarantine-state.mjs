// Quarantine lane, memory: which seeds each quarantined test has already been given, under which schedule, and what
// came of it. Pure functions over one JSON document (.exhumo/quarantine/state.json); the CLI (quarantine.mjs) and the
// simulation (quarantine-sim.mjs) share them, so the measured policy is the shipped policy.
//
// Seeds: per (test, schedule) the lane hands out seeds 1, 2, 3, ... in order and remembers the next one, so no seed
// runs twice. A planned seed that produced no result (engine killed, wall-clock limit) goes to that schedule's `lost`
// list and is handed out first next time; lost a second time, it is dropped and counted (`abandoned`).
// Schedules rotate: each run gives a test's share to its schedules with the fewest seeds so far.
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";

export const STATE_SCHEMA = "exhumo.quarantine-state/1";

/** The rotation. default = the hunt defaults (exhumo-clock-1, chaos 0.05, jump 4): published hashes are on it. */
export const SCHEDULES = [
  { name: "default", args: [], label: "exhumo-clock-1, chaos 0.05" },
  { name: "explore", args: ["--clock", "explore"], label: "clock explore" },
  { name: "explore-pp", args: ["--clock", "explore", "--pp", "p=0.1,qmax=5000,jump=4"], label: "clock explore + precision preemption" },
  { name: "sick-gentle", args: ["--sick", "gentle"], label: "sick CI machine (gentle: stalls <= 50 ms, slowdown <= 1.5x, slow disk)" },
];
export const scheduleOf = (name) => SCHEDULES.find((s) => s.name === name) || null;
/** Python / Node.js images run forked after start-up on the default clock: only that schedule is rotated for them. */
export const schedulesFor = (t, only = null) => (t.lang === "go" ? SCHEDULES : SCHEDULES.slice(0, 1)).filter((s) => !only || only.includes(s.name));

export const testKey = (e) => `${e.lang}:${e.lang === "go" ? (e.moduleRel ? e.moduleRel + "|" : "") + (e.pkg || ".") : e.file || ""}:${e.name}`;
export const dayKey = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);

export function emptyState(repo = null, now = Date.now()) {
  return { schema: STATE_SCHEMA, repo, created: new Date(now).toISOString(), updated: new Date(now).toISOString(), tests: {}, days: {}, runs: [] };
}
export function loadState(file) {
  if (!existsSync(file)) return null;
  const s = JSON.parse(readFileSync(file, "utf8"));
  if (s.schema !== STATE_SCHEMA) throw new Error(`${file}: not a quarantine state (${s.schema})`);
  return s;
}
export function saveState(file, s) { mkdirSync(dirname(file), { recursive: true }); s.updated = new Date().toISOString(); writeFileSync(file + ".tmp", JSON.stringify(s, null, 1) + "\n"); renameSync(file + ".tmp", file); }

const sched = (t, name) => (t.schedules[name] ||= { next: 1, lost: [], runs: 0, fails: 0, abandoned: 0 });
export const triedOf = (t) => Object.values(t.schedules || {}).reduce((a, c) => a + c.runs, 0);

/**
 * Merge a source's entries into the state. Tests no longer listed stay (with listed: false) so their seeds and
 * captures are kept; a test that comes back resumes where it stopped. Returns {added, kept, unlisted}.
 */
export function mergeEntries(s, entries, { source, now = Date.now() } = {}) {
  const at = new Date(now).toISOString(); const seen = new Set(); let added = 0, kept = 0;
  for (const e of entries) {
    const key = testKey(e); seen.add(key);
    const t = s.tests[key];
    if (!t) { s.tests[key] = { key, lang: e.lang, name: e.name, pkg: e.pkg || null, moduleRel: e.moduleRel || null, file: e.file || null, match: e.match || null, sources: [source], sourceIds: e.sourceId ? { [source]: String(e.sourceId) } : {}, url: e.url || null, rate: e.rate ?? null, signature: e.signature || null, added: at, listed: true, lastListed: at, status: "hunting", schedules: {}, captures: [] }; added++; }
    else { t.listed = true; t.lastListed = at; if (!t.sources.includes(source)) t.sources.push(source); if (e.sourceId) t.sourceIds[source] = String(e.sourceId); if (e.rate != null) t.rate = e.rate; if (e.signature) t.signature = e.signature; if (e.match) t.match = e.match; kept++; }
  }
  let unlisted = 0;
  for (const t of Object.values(s.tests)) if (t.sources.includes(source) && !seen.has(t.key)) {
    t.sources = t.sources.filter((x) => x !== source);
    if (!t.sources.length && t.listed) { t.listed = false; t.unlistedAt = at; unlisted++; }
  }
  return { added, kept, unlisted };
}

/** Tests that still get seeds: listed, runnable, not caught yet. */
export const hunting = (s) => Object.values(s.tests).filter((t) => t.listed && t.status === "hunting" && t.lang !== "unknown" && !t.unrunnable);

/**
 * Split `budget` seeds over the hunting tests: the tests with the fewest seeds so far first, at least `minChunk`
 * seeds per (test, schedule) hunt (an engine start costs about one seed), schedules with the fewest seeds first.
 * Returns [{key, schedule, seeds: [..]}]; does not change the state (record() does, from the results).
 */
export function allocate(s, budget, { minChunk = 4, only = null, keys = null, skip = null } = {}) {
  budget = Math.max(0, Math.floor(budget));
  let cand = hunting(s).filter((t) => (!keys || keys.includes(t.key)) && schedulesFor(t, only).some((x) => !skip?.(t, x.name)));
  cand.sort((a, b) => triedOf(a) - triedOf(b) || String(a.lastRun || "").localeCompare(String(b.lastRun || "")) || a.key.localeCompare(b.key));
  if (!cand.length || !budget) return [];
  const nT = Math.min(cand.length, Math.max(1, Math.floor(budget / minChunk)));
  cand = cand.slice(0, nT);
  const plan = [];
  cand.forEach((t, i) => {
    const share = Math.floor(budget / nT) + (i < budget % nT ? 1 : 0);
    const scs = schedulesFor(t, only).filter((x) => !skip?.(t, x.name)).map((x) => ({ x, c: t.schedules?.[x.name] || { next: 1, lost: [], runs: 0 } })).sort((a, b) => a.c.runs - b.c.runs || SCHEDULES.indexOf(a.x) - SCHEDULES.indexOf(b.x));
    if (!scs.length) return;
    const k = Math.max(1, Math.min(scs.length, Math.floor(share / minChunk)));
    for (let j = 0; j < k; j++) {
      const m = Math.floor(share / k) + (j < share % k ? 1 : 0); if (!m) continue;
      const c = scs[j].c; const seeds = [...c.lost.map((l) => l.seed)].slice(0, m);
      for (let x = c.next; seeds.length < m; x++) seeds.push(x);
      plan.push({ key: t.key, schedule: scs[j].x.name, seeds });
    }
  });
  return plan;
}

/**
 * Record a hunt's results for one (test, schedule). results: [{seed, status, hash, sig, ...}] (results.jsonl rows).
 * A failing seed (status other than ok / TOUT) is a capture. Returns {captures: [..], ran, lost}.
 */
export function record(s, key, schedule, planned, results, { now = Date.now(), run = null, isFail = defaultIsFail } = {}) {
  const t = s.tests[key]; if (!t) throw new Error(`unknown test ${key}`);
  const c = sched(t, schedule); const got = new Map(results.filter((r) => !r.rep).map((r) => [r.seed, r]));
  const caps = []; let ran = 0, lost = 0;
  const wasLost = new Set(c.lost.map((l) => l.seed));
  c.lost = c.lost.filter((l) => !planned.includes(l.seed));
  for (const seed of planned) {
    const r = got.get(seed);
    if (!r || r.status === "TOUT") {   // no result, or the real-time limit: the seed has not been tried
      lost++;
      if (wasLost.has(seed)) c.abandoned++; else c.lost.push({ seed, at: new Date(now).toISOString() });
      continue;
    }
    ran++; c.runs++;
    if (isFail(r, t)) {
      c.fails++;
      caps.push({ seed, schedule, args: scheduleOf(schedule)?.args || [], hash: r.hash, status: r.status, sig: r.sig ? String(r.sig).split("\n")[0].slice(0, 300) : null, tests: r.tests || [], at: new Date(now).toISOString(), day: dayKey(now), run, nthSeed: triedOf(t) });
    }
  }
  // the next fresh seed is past every planned seed, lost or not (lost ones are re-handed from the lost list)
  c.next = Math.max(c.next, ...planned.map((x) => x + 1));
  t.lastRun = new Date(now).toISOString();
  if (caps.length) { t.captures.push(...caps); if (t.status === "hunting") { t.status = "caught"; t.caughtAt = caps[0].at; t.caughtAfter = caps[0].nthSeed; } }
  const d = dayKey(now); s.days[d] = (s.days[d] || 0) + ran;
  return { captures: caps, ran, lost };
}
export function defaultIsFail(r, t) {
  if (r.status === "ok" || r.status === "TOUT") return false;
  if (t?.match) { try { return new RegExp(t.match).test(`${r.sig || ""}\n${r.last || ""}`) || r.match === true; } catch { return r.match === true; } }
  return true;
}

export const usedToday = (s, now = Date.now()) => s.days[dayKey(now)] || 0;

/** Every seed number a (test, schedule) has run: 1..next-1 minus the lost ones (for status and audits). */
export function triedRanges(c) {
  if (!c || c.next <= 1) return "";
  const lost = new Set(c.lost.map((l) => l.seed));
  const R = []; let a = null;
  for (let x = 1; x < c.next; x++) { if (!lost.has(x)) { if (a == null) a = x; } else if (a != null) { R.push(a === x - 1 ? `${a}` : `${a}..${x - 1}`); a = null; } }
  if (a != null) R.push(a === c.next - 1 ? `${a}` : `${a}..${c.next - 1}`);
  return R.join(",");
}
