// exhumo explain: "here is a seed that fails" -> "here is WHY".
// 1. record the failing run's clock-jump list and check that replaying the list gives the same hash
// 2. shrink: shortest failing prefix (binary search), then ddmin (Zeller) to a 1-minimal set of jumps
// 3. for each essential jump: the nearest passing run (that jump removed), the output diff, the guest state at the
//    jump (task, user pc, unwound user stack, Go goroutine) and the first divergence of the two interleavings
// Library: await explain({ initrd, seed, args, bin, out, params, sig, exact, window, end, patience, min, fix, anchored, jobs, log })
// Speed: up to `jobs` guests run at once (default 2). Every search step makes the same decisions as one guest would, in the
// same order: the extra guest only runs the tests that come next in that order (speculatively), so the jump sets,
// the report and the run count do not depend on `jobs` or on timing. Runs stop early once their signature is decided.
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { makePool } from "./explain-runner.mjs";
import { goSymbolizer, goLayoutJS } from "./gosym.mjs";

// llvm tools when installed (EXHUMO_NO_LLVM=1 ignores them); else the bundled pclntab/DWARF reader (lib/gosym.mjs)
export const has = (cmd) => { if (process.env.EXHUMO_NO_LLVM && /^llvm-/.test(cmd)) return false; try { execFileSync(cmd, ["--version"], { stdio: "ignore" }); return true; } catch { return false; } };

/** Go runtime struct offsets (g.m, g.sched, g.goid, m.curg) from DWARF, for goroutine attribution. null if unknown. */
export function goLayout(bin) {
  if (!bin) return null;
  if (!has("llvm-dwarfdump")) return goLayoutJS(bin);
  try {
    const d = execFileSync("llvm-dwarfdump", ["--name=runtime.g", "--name=runtime.m", "--name=runtime.gobuf", "--show-children", bin], { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] });
    const off = (st, mem) => { const i = d.indexOf(`DW_AT_name\t("${st}")`); if (i < 0) return null; const j = d.indexOf(`DW_AT_name\t("${mem}")`, i); const m = d.slice(j).match(/DW_AT_data_member_location\t\((\d+)\)/); return m ? +m[1] : null; };
    const L = { m: off("runtime.g", "m"), sched: off("runtime.g", "sched"), goid: off("runtime.g", "goid"), curg: off("runtime.m", "curg") };
    return Object.values(L).every((x) => x !== null) ? Object.entries(L).map(([k, v]) => `${k}=${v}`).join(",") : goLayoutJS(bin);
  } catch { return goLayoutJS(bin); }
}

export async function explain(o) {
const { initrd, args: progArgs = [], bin: BIN = null } = o; const seed = +o.seed;
const BUDGET = +(o.budget ?? 120); let budgetHit = false;
const END = +(o.end ?? 1500), OUT = o.out || "explain", WINDOW = +(o.window ?? 400);
mkdirSync(OUT, { recursive: true });
const logBuf = []; const log = (...a) => { const s = a.join(" "); (o.log || console.log)(s); logBuf.push(s); };
const progress = o.progress || ((s) => process.stderr.write(s));
const GOLAYOUT = o.goLayout ?? goLayout(BIN);
const P = o.params || {};
const JOBS = Math.max(1, +(o.jobs ?? 2) | 0);
// exhumo-park-1: the recorded run keeps its park points (gzipped, under <out>/park) and every later run starts from the
// last park point before the first read where its jump set differs from the recorded one (and before any read it
// locates or traces). On that clock a restored park point IS the run from boot, so the answers are the same as with
// --no-snapshots; explain checks it once (the recorded jump list restored from the last park point gives the
// recorded hash) and falls back to boots if not.
const PARKC = P.clock === "exhumo-park-1";
const PARKDIR = PARKC && o.snapshots !== false ? `${OUT}/park` : null;
const R = makePool(initrd, progArgs, { CHAOS: P.chaos ?? 0.05, JUMP: P.jump ?? 4, STEP: P.step ?? 0.02, JITTER: P.jitter ?? 1, MEM: P.mem ?? 256, KENV: P.kenv || "", GOLAYOUT, KCACHE: o.kcache === false ? 0 : 1, RECYCLE: o.recycle ?? 40,
  ...(PARKC ? { PARK: P.park?.every ?? 4000, ZEROFREE: P.zeroFree === false ? 0 : 1 } : {}) }, { workers: JOBS });
let POINTS = null, JREC = null; const ACC = { restored: 0, booted: 0 };
// the park point a run with jump set J (sorted) can start from: before the first read where J and the recorded jumps
// differ, and before `bound` (the first read the run locates or traces)
function fromFor(J, bound = Infinity) {
  if (!POINTS || !J) { ACC.booted++; return null; }
  let i = 0; while (i < J.length && i < JREC.length && J[i] === JREC[i]) i++;
  const d = Math.min(J[i] ?? Infinity, JREC[i] ?? Infinity, bound);
  let best = null; for (const p of POINTS) if (p.n < d && (!best || p.n > best.n)) best = p;
  if (best) ACC.restored++; else ACC.booted++;
  return best ? { dir: PARKDIR, k: best.k } : null;
}
const symTool = BIN ? (has("llvm-symbolizer") ? "llvm-symbolizer" : goSymbolizer(BIN) ? "gosym" : null) : null;
if (BIN && !symTool) log("note: no symbols (not a Go binary and llvm-symbolizer not found): stack frames are shown as addresses");
if (BIN && !GOLAYOUT) log("note: Go runtime layout unknown (a Go binary with DWARF is needed): threads, not goroutines, are the actors");
try {

// ---- failure signature: same kind of failure, not just "some failure" ----
const SIGRE = new RegExp(o.sig || String.raw`panic: .*|fatal error: .*|--- FAIL: \S+|BUG.*|WATCHDOG.*`);
const norm = (l) => o.exact ? l.trim() : l.replace(/0x[0-9a-f]+/g, "0x#").replace(/\d+/g, "#").trim();
const sigOf = (r) => { const l = r.lines.find((x) => SIGRE.test(x)); return r.status + "|" + (l ? norm(l.match(SIGRE)[0]) : ""); };

// ---- runs with a cache ----
// nruns: the runs the search consumed, in its own order (what one guest would have run; deterministic, drives the budget
// and patience). nexec: runs actually started, including speculative ones the search did not need (also deterministic).
const cache = new Map(); let nruns = 0, nexec = 0; const consumed = new Set();
let kcache = o.kcache !== false;
// structured progress for jobs (MCP job_status): phase, runs done / run budget, current failing jump-set size.
// Only numbers and fixed phase names: nothing here comes from the guest.
const PROG = { phase: "record", runs: 0, budget: BUDGET, recorded_jumps: null, essential_jumps: null, fixed_jumps: 0, studied: null, studied_total: null };
const onProgress = o.onProgress || (() => {});
const step = (patch = {}) => { Object.assign(PROG, patch); PROG.runs = nruns; onProgress({ ...PROG }); };
let timeoutMs = 300000, EARLY = null;
// start (or join) the run of jump set J; full: the result must come from a complete run (lines, hash, reads)
function launch(J, { full = false } = {}) {
  const key = J.join(","); const c = cache.get(key);
  if (c && !(full && c.partial)) return c.p;
  nexec++; const ex = nexec;
  const p = R.run({ seed, jumps: J, timeoutMs, early: full ? null : EARLY, nocache: !kcache, from: fromFor(J) }).then((r) => {
    const v = { fail: sigOf(r) === SIG, sig: sigOf(r), hash: r.hash, status: r.status, lines: r.lines, reads: r.reads, partial: !!r.partial };
    progress(`  run ${String(ex).padStart(3)}: ${J.length} jumps -> ${v.fail ? "FAIL(same)" : v.status === "ok" ? "pass" : "other:" + v.sig.slice(0, 50)}${r.stopped ? " (stopped early)" : ""} ${r.secs}s\n`);
    return v;
  });
  p.catch(() => {}); // a speculative run nobody waits for must not become an unhandled rejection
  cache.set(key, { p, partial: !full && !!EARLY }); return p;
}
const consume = (J) => { const key = J.join(","); if (!consumed.has(key)) { consumed.add(key); nruns++; step(); } };
async function runJ(J, opt) { const v = await launch(J, opt); consume(J); return v; }
// the first set (in order) that fails the same way, or -1. Up to JOBS runs at once: the next JOBS sets that have no result
// yet are started together and awaited together, so what runs never depends on timing.
async function firstFail(sets) {
  for (let i = 0; i < sets.length; ) {
    const batch = []; for (let k = i; k < sets.length && batch.length < JOBS; k++) if (!cache.has(sets[k].join(","))) batch.push(launch(sets[k]));
    await Promise.all(batch);
    // consume in order until a set that was not started yet
    for (; i < sets.length && cache.has(sets[i].join(",")); i++) { const v = await runJ(sets[i]); if (v.fail) return i; }
  }
  return -1;
}

// 1. record + verify
const t0 = Number(process.hrtime.bigint() / 1000000n); const nowMs = () => Number(process.hrtime.bigint() / 1000000n);
step();
const rec = await R.run({ seed, nocache: true }); nruns++; nexec++; step({ phase: "verify-replay", recorded_jumps: rec.jumps.length, essential_jumps: rec.jumps.length });
const SIG = sigOf(rec);
log(`seed ${seed}: ${rec.status} hash ${rec.hash}, ${rec.reads} clock reads, ${rec.jumps.length} jumps, signature "${SIG}"`);
// go test -race / TSan: the race detector's report names the two accesses (its stacks are the root-cause candidates)
const AG = await import("./agent.mjs");
const DR = rec.fail ? AG.parseDataRaces(rec.lines) : [];
const DRL = (() => { const i = rec.lines.findIndex((l) => /WARNING: DATA RACE|WARNING: ThreadSanitizer: data race/.test(l)); if (i < 0) return []; const L = []; for (let j = i; j < rec.lines.length && L.length < 14; j++) { if (j > i && /^={6,}/.test(rec.lines[j])) break; if (/^\s*(Goroutine|Thread) \S+ \(/.test(rec.lines[j])) break; if (rec.lines[j].trim()) L.push(rec.lines[j]); } return L; })();
if (DR.length) log(`the race detector reports a data race in this run (${DR[0].accesses.map((a) => `${a.kind} by goroutine ${a.goroutine}`).join(", ")}): its two stacks are the root-cause candidates`);
if (!rec.fail) { step({ phase: "done", essential_jumps: null }); log("seed does not fail: nothing to explain"); return { ok: false, reason: "seed does not fail", seed, hash: rec.hash, status: rec.status }; }
timeoutMs = Math.max(30000, rec.secs * 1000 * 4 + 20000);
{ const l = rec.lines.find((x) => SIGRE.test(x)); if (l && o.early !== false) { const m = norm(l.match(SIGRE)[0]); EARLY = { re: SIGRE.source, exact: !!o.exact, line: m, fatal: /^(panic: |fatal error: )/.test(m) }; } }
// the replay runs with the cached kernel Module (every later run does): it must give the record's hash, else go uncached
launch(rec.jumps, { full: true }); launch([]);
let rep = await runJ(rec.jumps, { full: true });
if (kcache && rep.hash !== rec.hash) { kcache = false; cache.clear(); consumed.clear(); nruns = 1; rep = await runJ(rec.jumps, { full: true }); log(`note: the cached kernel module changed the run: running uncached`); }
log(`replay of the recorded jump list: hash ${rep.hash} ${rep.hash === rec.hash ? "== (deterministic replay OK)" : "!= MISMATCH"}`);
step({ phase: "zero-jumps" }); const zero = await runJ([]);
log(`no jumps at all: ${zero.status} (${zero.fail ? "still fails the same way: the failure needs no preemption shift" : zero.status === "ok" ? "passes" : "a different outcome: " + zero.sig})`);
if (zero.fail) {
  step({ phase: "done", essential_jumps: 0 }); log("nothing to minimize");
  const r0 = { ok: true, seed, sig: SIG, hash: rec.hash, needsPreemption: false, runs: nruns };
  if (DR.length) { r0.dataRace = DR; r0.dataRaceLines = DRL; }
  r0.run = { initrd, args: progArgs, params: P };
  r0.rootCause = DR.length ? AG.rootCause(r0) : { kind: "schedule-independent", location: null, sentence: "The run fails the same way with no clock jump at all: this is not a race but an ordinary deterministic failure; debug it like a normal failing test." };
  r0.text = DR.length ? renderDataRace(r0, AG) : "The run fails the same way with no clock jump at all: the failure does not depend on the schedule (a plain bug, not a race).";
  writeFileSync(`${OUT}/report.json`, JSON.stringify(r0, null, 1)); writeFileSync(`${OUT}/explain.txt`, logBuf.join("\n") + "\n\n" + r0.text + "\n"); return r0;
}

if (PARKDIR) {
  // the park points: one more run of the recorded jump list keeps them (only now: a seed that fails without any jump
  // needs none), then the last one must restore to the recorded run; else every run boots. Not a search run.
  const cap = await R.run({ seed, jumps: rec.jumps, timeoutMs, nocache: !kcache, capture: PARKDIR });
  const last = cap.hash === rec.hash ? cap.points?.[cap.points.length - 1] : null;
  const chk = last ? await R.run({ seed, jumps: rec.jumps, timeoutMs, nocache: !kcache, from: { dir: PARKDIR, k: last.k } }) : null;
  ACC.check = { from: last?.k ?? null, atRead: last?.n ?? null, hash: chk?.hash ?? cap.hash, same: !!chk && chk.hash === rec.hash && chk.reads === rec.reads };
  if (ACC.check.same) { POINTS = cap.points; JREC = rec.jumps; }
  rec.points = cap.points;
  log(`park points: ${cap.points?.length ?? 0} kept (every ${P.park?.every} reads)${last ? `; restore of point ${last.k} (read ${last.n}) with the recorded jumps: hash ${chk.hash}` : ""} ${ACC.check.same ? "== recorded: later runs start from park points" : "!= recorded: every run boots"}`);
}

// 2a. shortest failing prefix
const J = rec.jumps; let lo = 0, hi = J.length;
step({ phase: "prefix", essential_jumps: hi });
if (o.min) lo = hi - 1; // minimal set given: skip the search // fails(J[0:hi]) = true, fails(J[0:lo]) = false
while (hi - lo > 1) {
  const mid = (lo + hi) >> 1;
  // speculation: also start the probe that comes next if this one passes (same probes, same order as one guest)
  const ahead = [mid]; for (let a = mid, b = hi; ahead.length < JOBS && b - a > 1; ) { const m2 = (a + b) >> 1; ahead.push(m2); a = m2; }
  for (const m of ahead) launch(J.slice(0, m));
  if ((await runJ(J.slice(0, mid))).fail) { hi = mid; PROG.essential_jumps = hi; } else lo = mid;
  await Promise.all(ahead.map((m) => launch(J.slice(0, m)))); // keep what runs independent of timing
}
let cur = J.slice(0, hi);
log(`shortest failing prefix: ${cur.length} jumps (last at read ${cur[cur.length - 1]}) after ${nruns} runs`);

// 2b. ddmin (Zeller): 1-minimal failing subset of c (each test runs fixed ∪ subset).
// Gives up (returns null) if nothing could be removed within `patience` runs: the failure is too fragile for global removal.
// subsets: also test each part on its own (Zeller); without, only complements are tested (fixed context: a part alone
// almost never keeps a fragile failure, and the complements are what 1-minimality needs).
async function ddmin(c, fixed = [], patience = Infinity, limit = BUDGET, { subsets = true } = {}) {
  let gran = 2; const start = nruns; let any = false;
  const set = (sub) => [...fixed, ...sub].sort((x, y) => x - y);
  while (c.length >= 2) {
    if (!any && nruns - start > patience) return null;
    if (nruns >= limit) { budgetHit = nruns >= BUDGET; break; } // keep the smallest failing set found so far (still failing)
    const size = Math.ceil(c.length / gran), parts = []; for (let i = 0; i < c.length; i += size) parts.push(c.slice(i, i + size));
    let reduced = false;
    // the same tests in the same order as one at a time: parts, then complements; the first that fails wins
    const tests = []; if (subsets) for (const p of parts) tests.push({ sub: p, part: true });
    for (const p of parts) { const comp = c.filter((x) => !p.includes(x)); if (comp.length) tests.push({ sub: comp, part: false }); }
    const k = await firstFail(tests.map((x) => set(x.sub)));
    if (k >= 0) { const x = tests[k]; c = x.sub; gran = x.part ? 2 : Math.max(gran - 1, 2); reduced = true; }
    if (reduced) { any = true; step({ essential_jumps: c.length, fixed_jumps: fixed.length }); }
    if (!reduced) { if (gran >= c.length) break; gran = Math.min(gran * 2, c.length); }
  }
  return c;
}
let FIX = [], min;
if (o.min) { min = String(o.min).split(",").map(Number); FIX = o.fix ? cur.slice(0, +o.fix) : []; }
else {
  // global ddmin first, with half of the run budget; a fragile failure (one where removing early jumps changes
  // everything after them) reduces badly that way, so then also try "anchored": keep the early jumps as fixed
  // context and minimize only the last s jumps before the failure. Keep whichever needs fewer essential jumps.
  // runs without any reduction before ddmin gives up: global ddmin is cut short sooner (by granularity 4: a failure
  // that no quarter can be removed from is fragile), anchored ddmin keeps the old patience
  const pat = +(o.patience ?? 9), patA = +(o.anchoredPatience ?? 24);
  step({ phase: "ddmin", essential_jumps: cur.length });
  min = o.anchored ? null : await ddmin(cur, [], pat, nruns + Math.floor(BUDGET / 2));
  if (!min || min.length > 12) {
    log(min ? `global ddmin: ${cur.length} -> ${min.length} jumps; trying anchored mode for a smaller set` : `global ddmin made no progress (removing any large chunk of jumps changes the failure): anchored mode`);
    for (const s of [16, 64, 256]) {
      if (s > cur.length || nruns >= BUDGET) break;
      const fix = cur.slice(0, cur.length - s); step({ phase: "ddmin-anchored", essential_jumps: s, fixed_jumps: fix.length });
      const res = await ddmin(cur.slice(-s), fix, patA, BUDGET, { subsets: !!o.subsets });
      log(`  anchored on the first ${fix.length} jumps: last ${s} -> ${res ? res.length : "no progress"} (${nruns} runs)`);
      if (!res) break;
      if (!min || res.length < min.length || FIX.length) { FIX = fix; min = res; }
      if (res.length > s / 4 || budgetHit) break;
    }
    if (!min) { FIX = cur.slice(0, -1); min = cur.slice(-1); }
  }
}
const ALL = (m) => [...FIX, ...m].sort((x, y) => x - y);
step({ phase: "minimal-run", essential_jumps: min.length, fixed_jumps: FIX.length });
const minR = await runJ(ALL(min), { full: true });
if (budgetHit) log(`run budget (${BUDGET}) reached: the jump set below still fails but may not be minimal (raise --budget)`);
log(`ddmin: ${J.length} -> ${min.length} essential jump(s) at clock read(s) [${min.join(", ")}]${FIX.length ? ` on top of ${FIX.length} fixed context jumps (all before read ${FIX[FIX.length - 1]})` : ""} after ${nruns} runs total (${((nowMs() - t0) / 1000).toFixed(0)} s)`);
const MAXE = +(o.maxEssential ?? 6);
const studied = min.length > MAXE ? min.slice(-MAXE) : min; // the essential jumps closest to the failure

// 3. locate + nearest passing variants
const sym = symbolizer(symTool ? BIN : null, symTool);
const GO = !!GOLAYOUT;
// the located run and every contrast run (one essential jump removed) are independent: run them together
const passRuns = studied.map((jx) => { const J2 = ALL(min.filter((x) => x !== jx)), tr = { from: Math.max(1, jx - 50), to: Math.max(jx + WINDOW, minR.reads + 200), deep: true }; return R.run({ seed, jumps: J2, trace: tr, timeoutMs, nocache: !kcache, from: fromFor(J2, tr.from) }); });
for (const p of passRuns) p.catch(() => {});
const locTr = { from: Math.max(1, Math.min(min[0] - 50, minR.reads - END)), to: 1e12, deep: true };
const minLoc = await R.run({ seed, jumps: ALL(min), locate: min, trace: locTr, timeoutMs, nocache: !kcache, from: fromFor(ALL(min), Math.min(locTr.from, ...min)) }); nruns++; nexec++; step({ phase: "locate" });
log(`located run hash ${minLoc.hash} ${minLoc.hash === minR.hash ? "== minimal run (locator does not perturb)" : "!= minimal run (locator PERTURBS)"}`);
const report = { seed, sig: SIG, budgetHit, jumpsBefore: J.length, prefix: cur.length, fixed: FIX.length, fixedUntil: FIX[FIX.length - 1] || null, jumpsAfter: min.length, min, essential: [] };
function story(tr) { // the run as steps: which goroutine/thread runs where (innermost user frame); preemptions marked
  const o = []; let last = null; const lastOn = new Map(); // tid -> last user-level step on that thread
  const push = (x) => { const key = x.who + x.where + x.kind; if (key !== last) o.push(x); last = key; };
  for (const t of tr) {
    const [read, tid, pc, jump, frames, , goid, gframes, path] = t;
    const f = sym(frames || []), gf = gframes ? sym(gframes) : null;
    const pre = f.some((x) => /goschedImpl|gopreempt_m|preemptPark|asyncPreempt/.test(x.fn));
    if (goid) {
      const src = gf || f; const uf = src.find((x) => !isRuntime(x.fn)); if (!uf) continue;
      const st = { read, tid, who: `G${goid}`, where: `${uf.fn} ${uf.fl}`, kind: gf ? "resume" : "run", jump: !!jump };
      const prev = lastOn.get(tid); if (prev && prev.who !== st.who && prev.kind === "run" && !prev.parked) push({ ...prev, read, kind: "switched-out" });
      push(st); lastOn.set(tid, st);
    } else if (pre) { const prev = lastOn.get(tid); if (prev) { push({ ...prev, read, kind: "PREEMPTED" }); prev.parked = true; } }
    else if (!GO) { // C/pthreads: threads are the actors; leaving user code outside a syscall = preempted
      const uf = f.find((x) => !isRuntime(x.fn)); const prev = lastOn.get("cur");
      if (prev && prev.tid !== tid && prev.path === "k" && prev.kind === "run") push({ ...prev, read, kind: "PREEMPTED" });
      if (!uf) { lastOn.set("cur", { tid, kind: "kernel", path }); continue; }
      const st = { read, tid, who: `T${tid}`, where: `${uf.fn} ${uf.fl}`, kind: "run", path, jump: !!jump }; push(st); lastOn.set("cur", st);
    }
  }
  return o;
}
function raceOf(fs, ps) { // victim: preempted/switched out in the failing run, not at that point in the passing run; interlopers: what runs before it resumes
  const tag = (x) => x.who + "@" + x.where;
  const passPre = new Set(ps.filter((x) => x.kind === "PREEMPTED" || x.kind === "switched-out").map(tag));
  const cand = fs.filter((x) => x.kind === "PREEMPTED" || x.kind === "switched-out");
  const v = cand.find((x) => !passPre.has(tag(x))) || cand[0]; if (!v) return null;
  const after = fs.slice(fs.indexOf(v) + 1); const inter = new Map(); const whos = new Map();
  for (const x of after) { if (x.who === v.who) break; if (x.kind === "PREEMPTED" || x.kind === "switched-out") continue; inter.set(x.where, (inter.get(x.where) || 0) + 1); if (!whos.has(x.where)) whos.set(x.where, []); if (!whos.get(x.where).includes(x.who)) whos.get(x.where).push(x.who); }
  return { victim: { who: v.who, where: v.where, how: v.kind, read: v.read }, interlopers: [...inter.keys()].slice(0, 4).map((w) => ({ where: w, who: whos.get(w) })), resumes: after.find((x) => x.who === v.who) || null };
}
if (studied.length < min.length) log(`studying the last ${studied.length} of ${min.length} essential jumps (closest to the failure; --max-essential to change)`);
step({ phase: "contrast", studied: 0, studied_total: studied.length });
for (const jx of studied) {
  const pass = ALL(min.filter((x) => x !== jx));
  const pR = await passRuns[studied.indexOf(jx)]; nruns++; nexec++;
  const L = minLoc.locs.find((l) => l.read === jx) || {};
  const ent = { read: jx, why: kpath(L.why), tid: L.tid, comm: L.comm, outLines: L.outLines, frames: sym(L.frames || []), passStatus: pR.status, passHash: pR.hash, passSig: sigOf(pR) };
  ent.afterLine = minLoc.lines[Math.max(0, (L.outLines || 0) - 1)] || "(start)";
  const tf = minLoc.trace.filter((t) => t[0] >= jx && t[0] <= jx + WINDOW), tp = pR.trace.filter((t) => t[0] >= jx);
  let k = 0; while (k < tf.length && k < tp.length && tf[k][1] === tp[k][1] && tf[k][2] === tp[k][2]) k++;
  ent.divergeAt = tf[k] ? tf[k][0] : null;
  const K = Math.max(0, k - 30);
  const fsAll = story(tf.slice(K)), psAll = story(tp.slice(K));
  ent.race = raceOf(fsAll, psAll);
  const from = ent.race ? Math.max(0, fsAll.findIndex((x) => x.read >= (ent.race.victim.read)) - 2) : 0;
  ent.failSide = fsAll.slice(from, from + 40); ent.passSide = psAll.filter((x) => x.read >= (ent.failSide[0]?.read || 0)).slice(0, 40);
  ent.outDiff = diff(minR.lines, pR.lines);
  // the last moments before the failure, in both runs (same read range)
  const endFrom = minR.reads - END;
  ent.endFail = story(minLoc.trace.filter((t) => t[0] >= endFrom)).slice(-16);
  ent.endPass = story(pR.trace.filter((t) => t[0] >= endFrom && t[0] <= minR.reads + 200)).slice(-16);
  ent.crashFail = crashFns(minR.lines); ent.crashPass = crashFns(pR.lines);
  report.essential.push(ent); step({ studied: report.essential.length });
}
step({ phase: "done" });
report.runs = nruns; report.runsStarted = nexec; report.jobs = JOBS; report.secs = Math.round((nowMs() - t0) / 1000);
if (PARKC) { report.snapshots = { clock: "exhumo-park-1", every: P.park?.every, used: !!POINTS, points: rec.points?.length ?? 0, check: ACC.check ?? null, restoredRuns: ACC.restored, bootedRuns: ACC.booted };
  log(`park points: ${ACC.restored} runs started from a park point, ${ACC.booted} from boot`); }
log(`${nruns} runs (${nexec} started, ${nexec - nruns} of them speculative and not needed), up to ${JOBS} at once`);
// for `exhumo report` and agents: the run this report explains, and the structured root cause (lib/agent.mjs)
report.ok = true; report.hash = rec.hash; report.run = { initrd, args: progArgs, params: P };
if (DR.length) { report.dataRace = DR; report.dataRaceLines = DRL; }
try { report.rootCause = AG.rootCause(report); } catch {}
writeFileSync(`${OUT}/report.json`, JSON.stringify(report, null, 1));
const human = render(report, AG); writeFileSync(`${OUT}/explain.txt`, logBuf.join("\n") + "\n\n" + human);
report.ok = true; report.hash = rec.hash; report.text = human; report.reportFile = `${OUT}/report.json`; report.textFile = `${OUT}/explain.txt`;
return report;
} finally { await R.close(); if (PARKDIR && !o.keepSnapshots) try { rmSync(PARKDIR, { recursive: true, force: true }); } catch {} }
}

// ---------- helpers ----------
function kpath(w) { if (!w) return "?"; const f = w.split("<").map((x) => x.replace(/^unstripped\./, "")); const sc = f.find((x) => /^__wasm_sys_/.test(x)); return sc ? `syscall ${sc.replace("__wasm_sys_", "")} (the program read the clock)` : `kernel ${f.slice(0, 4).join("<")} (timer/scheduler path)`; }
function symbolizer(bin, tool = "llvm-symbolizer") {
  const memo = new Map();
  const js = bin && tool === "gosym" ? goSymbolizer(bin) : null;
  return (frames) => {
    const adj = frames.map((a, i) => (i === 0 ? BigInt(a) : BigInt(a) - 4n)).map((a) => (a < 0x1000n ? 0n : a)); // return addresses -> call site
    const need = [...new Set(adj.filter((a) => a && !memo.has(a)))];
    if (need.length && js) for (const a of need) {
      const fr = js(a).map((f) => ({ a: "0x" + a.toString(16), fn: f.fn, fl: `${/^[/<?]/.test(f.file) ? "" : "./"}${f.file}${f.line > 0 ? `:${f.line}` : ""}`.replace(/^.*\/(src|pkg\/mod)\//, ""), s: "" }));
      fr.forEach((x) => (x.s = `${x.fn} ${x.fl}`)); memo.set(a, fr.length ? fr : [{ a: "0x" + a.toString(16), fn: "??", fl: "??", s: "0x" + a.toString(16) }]);
    }
    else if (need.length && bin) {
      let outp = "";
      try { outp = execFileSync("llvm-symbolizer", ["--obj=" + bin, "--inlining", ...need.map((a) => "0x" + a.toString(16))], { encoding: "utf8", maxBuffer: 1 << 26 }); } catch {}
      const groups = outp.trim().split(/\n\s*\n/);
      need.forEach((a, i) => { const ls = (groups[i] || "??\n??").split("\n"); const fr = []; for (let q = 0; q + 1 < ls.length; q += 2) fr.push({ a: "0x" + a.toString(16), fn: ls[q], fl: ls[q + 1].replace(/:0$/, "").replace(/^.*\/(src|pkg\/mod)\//, ""), s: "" }); fr.forEach((x) => (x.s = `${x.fn} ${x.fl}`)); memo.set(a, fr); });
    }
    const r = []; let prev = null;
    for (const a of adj) { if (!a || a === prev) continue; prev = a; for (const m of memo.get(a) || [{ a: "0x" + a.toString(16), fn: "??", fl: "??", s: "0x" + a.toString(16) }]) r.push(m); }
    // the LR entry duplicates the caller found by the frame chain unless the top function is a leaf
    const top = memo.get(adj[0])?.length || 1; if (adj[1] !== undefined && adj[2] !== undefined) { const l1 = memo.get(adj[1]) || [], l2 = memo.get(adj[2]) || []; if (l1.length && l2.length && l1[l1.length - 1].fn === l2[l2.length - 1].fn) r.splice(top, l1.length); }
    return r;
  };
}
function isRuntime(fn) { return /^(runtime\.|runtime\/|internal\/|syscall\.|sync\.|sync\/atomic\.|time\.|aeshash|gogo|\?\?|__|_dl_|start_thread|clone|syscall$|_IO_|pthread_|futex|lll_|context\.|os\.|io\.|bufio\.|net\.|crypto\/|fmt\.|reflect\.|strconv\.|testing\.|golang\.org\/x\/net\/)/.test(fn); }
function crashFns(lines) { // functions named in a crash's stack trace (Go panics, C backtraces)
  const i = lines.findIndex((l) => /^(panic: |fatal error: |goroutine \d+ \[)/.test(l)); if (i < 0) return [];
  return [...new Set(lines.slice(i).map((l) => (l.match(/^(\S+)\((?:0x[0-9a-f]|\.\.\.|\{|\)$)/) || [])[1]).filter((f) => f && !/^(goroutine|panic|created)$/.test(f) && !isRuntime(f)))].slice(0, 12);
}
function diff(a, b) {
  let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let ja = a.length - 1, jb = b.length - 1; while (ja >= i && jb >= i && a[ja] === b[jb]) { ja--; jb--; }
  return { common: i, fail: a.slice(i, Math.min(ja + 1, i + 6)), pass: b.slice(i, Math.min(jb + 1, i + 6)) };
}
// the ROOT CAUSE line of the text report: the same attribution as the agent format, the UI and share (lib/agent.mjs)
function rootCauseLines(r, AG) {
  const rc = r.rootCause; if (!rc) return [];
  const lab = (l) => (l ? `${l.file}:${l.line}${l.dependency && l.module ? ` (module ${l.module})` : ""}` : null);
  const o = [``, `  ROOT CAUSE: ${rc.location ? `${lab(rc.location)}  (${rc.location.short})` : "location uncertain"}`];
  if (rc.uncertain && rc.candidates?.length) o.push(`    candidates: ${rc.candidates.map(lab).join(", ")}`);
  const s = AG?.rootCauseSentence ? AG.rootCauseSentence(rc) : null; if (s) o.push(`    ${s}`);
  return o;
}
function renderDataRace(r, AG) {
  const o = [`WHY seed ${r.seed} fails  (${r.sig.split("|")[1] || r.sig})`];
  o.push(`  The race detector reports a data race${r.needsPreemption === false ? ", and the run fails the same way with no clock jump at all: the detector flags these unsynchronized accesses on every schedule, so no particular interleaving is needed" : ""}.`);
  o.push(...rootCauseLines(r, AG));
  if (r.dataRaceLines?.length) { o.push(``, `  The race report (from the run's output):`); for (const l of r.dataRaceLines) o.push(`    ${l}`); }
  return o.join("\n");
}
function render(r, AG) {
  if (r.rootCause?.kind === "data-race" && !r.essential?.length) return renderDataRace(r, AG);
  const o = [];
  o.push(`WHY seed ${r.seed} fails  (${r.sig.split("|")[1] || r.sig})`);
  o.push(`  The failing run had ${r.jumpsBefore} clock jumps (each shifts when the kernel/runtime sees time pass, hence where preemptions land).`);
  if (r.fixed) o.push(`  This failure is fragile: removing early jumps changes everything after them. Keeping the first ${r.fixed} jumps (up to read #${r.fixedUntil}) as context,`, `  ${r.jumpsAfter} of the remaining ones ${r.jumpsAfter === 1 ? "is" : "are"} needed; removing any one of ${r.jumpsAfter === 1 ? "it" : "them"} changes the outcome. (${r.runs} runs, ${r.secs} s)`);
  else o.push(`  ${r.jumpsAfter} ${r.jumpsAfter === 1 ? "is" : "are"} enough to fail, and removing any single one makes the run pass. (${r.runs} runs, ${r.secs} s)`);
  o.push(...rootCauseLines(r, AG));
  if (r.rootCause?.kind === "data-race" && r.dataRaceLines?.length) { o.push(``, `  The race report (from the run's output):`); for (const l of r.dataRaceLines) o.push(`    ${l}`); }
  const best = AG?.pickRaceGroup ? AG.pickRaceGroup(r) : null; // the group the root cause rests on
  const ec = r.essential.find((e) => e.crashFail.length);
  if (ec) { // the failure printed a stack: the race is between the crashing code and the code the other outcome crashed in / that ran just before
    const inC = (x, fns) => fns.some((f) => x.where.startsWith(f + " ") || x.where.includes(f.replace(/^.*\//, "") + " "));
    const last = (st, fns) => [...st].reverse().find((x) => (x.kind === "run" || x.kind === "resume") && inC(x, fns));
    const a = last(ec.endFail, ec.crashFail), b = last(ec.endFail, ec.crashPass.filter((f) => !ec.crashFail.includes(f))) || [...ec.endFail].reverse().find((x) => a && x.who !== a.who && (x.kind === "run" || x.kind === "resume"));
    o.push(``, `  THE RACE (from the crash stacks and the last steps before the failure):`);
    o.push(`    crashing side : ${a ? `${a.who} at ${a.where}` : ec.crashFail[0]}   [crash stack: ${ec.crashFail.slice(0, 3).join(" < ")}]`);
    if (b) o.push(`    other side    : ${b.who} at ${b.where}  (last seen at #${b.read})`);
    if (ec.crashPass.length && ec.passSig !== r.sig) o.push(`    without jump #${ec.read} the run ends with "${ec.passSig.split("|")[1] || ec.passStatus}" in ${ec.crashPass.slice(0, 3).join(" < ")}: same two sides, other order.`);
    o.push(`    Last steps before the failure (failing run):`); for (const x of ec.endFail.slice(-10)) o.push(`      #${String(x.read).padEnd(6)} ${x.who.padEnd(7)} ${x.kind.padEnd(7)} ${x.where}`);
    o.push(`    Same moment, run without jump #${ec.read}:`); for (const x of ec.endPass.slice(-10)) o.push(`      #${String(x.read).padEnd(6)} ${x.who.padEnd(7)} ${x.kind.padEnd(7)} ${x.where}`);
  }
  if (best && !ec) {
    const { victim, interlopers, resumes } = best.e.race;
    o.push(``, `  THE RACE (${best.n}/${r.essential.length} essential jumps lead to this same split):`);
    o.push(`    ${victim.who} is ${victim.how === "PREEMPTED" ? "preempted" : "switched out"} at  ${victim.where}`);
    if (interlopers.length) { o.push(`    and before it runs again:`); for (const x of interlopers) o.push(`      ${x.who.length > 3 ? x.who.slice(0, 3).join(", ") + ` +${x.who.length - 3} more` : x.who.join(", ")}  run  ${x.where}`); }
    else o.push(`    (no other user code was sampled before it resumes)`);
    if (resumes) o.push(`    ${victim.who} resumes at #${resumes.read} at ${resumes.where}`);
    o.push(`    In the nearest ${best.e.passStatus === "ok" ? "passing" : "non-matching (" + (best.e.passSig.split("|")[1] || best.e.passStatus) + ")"} run (jump #${best.e.read} removed) ${victim.who} is not interrupted there.`);
  }
  r.essential.forEach((e, i) => {
    o.push(``, `  Jump ${i + 1}/${r.essential.length} at clock read #${e.read} — ${e.comm} tid ${e.tid}, ${e.why}`);
    o.push(`    output so far ends with: ${JSON.stringify(e.afterLine)}`);
    const uf = e.frames.filter((f) => !isRuntime(f.fn)).slice(0, 2);
    o.push(`    thread was in: ${e.frames[0] ? e.frames[0].fn : "?"}${uf.length ? "  < " + uf.map((f) => `${f.fn} ${f.fl}`).join(" < ") : ""}`);
    o.push(`    without it: ${e.passStatus === "ok" ? "PASS" : e.passSig.split("|")[1] || e.passStatus}; runs split at read #${e.divergeAt}${e.race ? `; ${e.race.victim.who} ${e.race.victim.how} at ${e.race.victim.where}` : ""}`);
  });
  const e0 = best ? best.e : r.essential[0];
  if (e0) {
    const W = (x) => `#${String(x.read).padEnd(6)} ${x.who.padEnd(7)} ${x.kind === "run" ? "runs   " : x.kind === "resume" ? "resumes" : x.kind.padEnd(7)} ${x.where}`;
    o.push(``, `  Side by side (jump #${e0.read}):`, `    FAILING run`); for (const x of e0.failSide.slice(0, 14)) o.push(`      ${W(x)}`);
    o.push(`    ${e0.passStatus === "ok" ? "PASSING" : "OTHER-OUTCOME"} run (jump removed: ${e0.passSig.split("|")[1] || e0.passStatus})`); for (const x of e0.passSide.slice(0, 14)) o.push(`      ${W(x)}`);
    o.push(`    output: after ${e0.outDiff.common} identical lines`); for (const l of e0.outDiff.fail) o.push(`      - ${l}`); for (const l of e0.outDiff.pass) o.push(`      + ${l}`);
  }
  return o.join("\n");
}
