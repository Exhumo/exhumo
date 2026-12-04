// exhumo quarantine sync | run | status (opt-in): the quarantine lane. Flake tools already know WHICH tests are flaky;
// the lane gives each of them a share of a seed budget on every CI run (or on a schedule), inside the deterministic
// engine, rotating schedules (exhumo-clock-1, explore, explore + --pp). Seeds already given are remembered
// (lib/quarantine-state.mjs), so the budget accumulates across runs: a 1-in-500 flake is caught over days, not in one
// hunt. A failing seed is a capture: replayed (same hash twice), explained (exhumo-clock-1 seeds), shared as a
// capsule (exhumo share) and reported through the result card (PR comment / issue, Slack, Teams, dashboard). When a
// later build passes the captured seeds, the lane runs exhumo certify on the two images.
//
//   .exhumo/quarantine/state.json   tests, seeds given per schedule, captures, fixes (commit it, or cache it in CI)
//   .exhumo/quarantine/images/      one image per test and build (kept while a capture refers to it)
//   .exhumo/quarantine/hunts/       the hunt directories of captures (others are removed once recorded)
//   .exhumo/quarantine/caught/      capsules, explain reports and certificates of captures
// Plans: limits are notices (lib/plan.mjs): Free covers one repository and a small daily seed budget.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, readdirSync, copyFileSync, statSync } from "node:fs";
import { join, resolve, relative, basename, dirname } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import * as Q from "./quarantine-state.mjs";
import * as S from "./quarantine-sources.mjs";
import { currentPlan, upsell, exhumoHome, PLANS } from "./plan.mjs";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "exhumo.mjs");
const say = (s) => process.stderr.write(s + "\n");
const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");
const slug = (k) => k.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) + "-" + createHash("sha1").update(k).digest("hex").slice(0, 6);
const q = (s) => (/^[\w@%+=:,./^$-]+$/.test(String(s)) ? String(s) : `'${String(s).replace(/'/g, `'\\''`)}'`);
const reRun = (name) => name.split("/").map((p) => `^${p.replace(/[.*+?()|[\]{}\\^$]/g, "\\$&")}$`).join("/");

export const LANE_SCHEMA = "exhumo.quarantine/1";
export const lanePaths = (root) => { const d = join(resolve(root), ".exhumo", "quarantine"); return { dir: d, state: join(d, "state.json"), images: join(d, "images"), hunts: join(d, "hunts"), caught: join(d, "caught") }; };

// ------------------------------------------------------------------ config and plan
export function laneConfig(root) {
  const f = join(root, ".exhumo", "config.yml");
  if (!existsSync(f)) return {};
  return import("./integrations/yaml.mjs").then(({ parseYaml }) => (parseYaml(readFileSync(f, "utf8")) || {}).quarantine || {}).catch(() => ({}));
}

/** The plan's lane limits. Plans written before the lane get the Free numbers. */
export function laneLimits(plan) {
  const L = { open: { repos: Infinity, seedsPerDay: 20000 }, free: { repos: 1, seedsPerDay: 150 }, team: { repos: 25, seedsPerDay: 3000 }, business: { repos: Infinity, seedsPerDay: 20000 } };
  return plan.quarantine || L[plan.id] || L.free;
}

const registryFile = (env) => join(exhumoHome(env), "quarantine-repos.json");
const readRegistry = (env) => { try { return JSON.parse(readFileSync(registryFile(env), "utf8")); } catch { return {}; } };
/**
 * Repositories this machine runs the lane for (Free covers one). Notice only: CI machines start empty.
 * counted: false for the bundled demo and for a directory without a git remote (a throwaway copy): they never take
 * the plan's slot, so trying the demo first leaves it for your own repository.
 */
export function repoGate(repo, plan, { env = process.env, register = true, counted = true } = {}) {
  const lim = laneLimits(plan);
  const reg = readRegistry(env);
  const names = Object.keys(reg);
  if (!counted) return { ok: true, counted: false, repos: names, limit: lim.repos };
  if (names.includes(repo) || names.length < lim.repos) {
    if (register && !names.includes(repo)) { try { mkdirSync(dirname(registryFile(env)), { recursive: true }); writeFileSync(registryFile(env), JSON.stringify({ ...reg, [repo]: new Date().toISOString() }, null, 1)); } catch {} }
    return { ok: true, repos: [...new Set([...names, repo])], limit: lim.repos };
  }
  const u = upsell("quarantine.repos", plan, { done: `Preview only: the ${plan.label} plan's quarantine lane covers ${lim.repos} repositor${lim.repos === 1 ? "y" : "ies"} on this machine (${names.slice(0, 3).join(", ")}), so for ${repo} the seeds are planned but not run. To move the slot here: exhumo quarantine release ${names[0]}.` });
  return { ok: false, repos: names, limit: lim.repos, ...u };
}
/** exhumo quarantine release <repo>: frees a repository's slot on this machine (its lane state is kept) */
export function releaseRepo(repo, { env = process.env } = {}) {
  const reg = readRegistry(env);
  if (!repo) return { released: null, repos: Object.keys(reg) };
  const had = repo in reg; delete reg[repo];
  if (had) { mkdirSync(dirname(registryFile(env)), { recursive: true }); writeFileSync(registryFile(env), JSON.stringify(reg, null, 1)); }
  return { released: had ? repo : null, repos: Object.keys(reg) };
}
/** the bundled demo module (examples/flaky-demo) */
const isDemo = (root) => { try { return /^module\s+example\.com\/flaky-demo\s*$/m.test(readFileSync(join(root, "go.mod"), "utf8")); } catch { return false; } };

// ------------------------------------------------------------------ child processes (whole tree killed on timeout)
function run(args, { cwd, timeoutMs = 3600e3, env = process.env } = {}) {
  return new Promise((res) => {
    const t0 = Date.now();
    const ch = spawn(process.execPath, [BIN, ...args], { cwd, env, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "", killed = false;
    ch.stdout.on("data", (d) => { out += d; if (out.length > 64e6) out = out.slice(-32e6); });
    ch.stderr.on("data", (d) => { err += d; if (err.length > 4e6) err = err.slice(-2e6); });
    const kill = () => { killed = true; try { if (process.platform === "win32") spawn("taskkill", ["/pid", String(ch.pid), "/T", "/F"]); else process.kill(-ch.pid, "SIGKILL"); } catch { try { ch.kill("SIGKILL"); } catch {} } };
    const tm = setTimeout(kill, Math.max(1000, timeoutMs));
    ch.on("close", (code) => { clearTimeout(tm); let j = null; try { j = JSON.parse(out); } catch {} res({ code, j, out, err, killed, secs: (Date.now() - t0) / 1000 }); });
  });
}
const tail = (s, n = 4) => String(s || "").trim().split(/\r?\n/).slice(-n).join(" | ").slice(0, 600);

// ------------------------------------------------------------------ what a test runs
export function testArgs(t) {
  if (t.lang === "go") return ["-test.run", reRun(t.name), "-test.timeout", "120s"];
  if (t.lang === "python") return ["pytest", "-x", "-q", t.name];
  if (t.lang === "node") return ["node", "--test", ...(t.name && t.name !== t.file ? ["--test-name-pattern", reRun(t.name).replace(/\//g, " ")] : []), t.file];
  return [];
}
const replayCmd = (img, c, t) => ["exhumo", "replay", img, "--seed", String(c.seed), ...c.args, "--expect", c.hash, "--", ...testArgs(t)].map(q).join(" ");

/** Build (or reuse) the image of a test for this run. Go: exhumo build <pkg> --test. Images are content-addressed. */
async function imageFor(t, root, P, cache, { log, env, deadline }) {
  if (t.image) { const f = resolve(root, t.image); if (!existsSync(f)) return { error: `image ${t.image} not found` }; return { path: f, sha: sha(f).slice(0, 12) }; }
  if (t.lang !== "go") return { dir: root, sha: null };   // Python / Node: exhumo hunt <dir> -- <cmd> builds the runtime image
  const ck = `${t.moduleDir || "."}\0${t.pkg}`; if (cache.has(ck)) return cache.get(ck);
  const out = join(P.images, slug(t.key), "build");
  rmSync(out, { recursive: true, force: true }); mkdirSync(out, { recursive: true });
  const r = await run(["build", t.pkg || ".", "--test", "--dir", resolve(root, t.moduleDir || "."), "-o", out, "--json"], { cwd: resolve(root, t.moduleDir || "."), env, timeoutMs: Math.max(60e3, deadline - Date.now()) });
  const init = r.j?.initrd || (existsSync(out) ? readdirSync(out).filter((f) => f.endsWith(".cpio.gz")).map((f) => join(out, f))[0] : null);
  if (!init || !existsSync(init)) { const e = { error: `build failed: ${tail(r.j?.error || r.err || r.out)}` }; cache.set(ck, e); return e; }
  const h = sha(init).slice(0, 12); const keep = join(P.images, slug(t.key), `${h}.cpio.gz`);
  if (!existsSync(keep)) copyFileSync(init, keep);
  rmSync(out, { recursive: true, force: true });
  const v = { path: keep, sha: h }; cache.set(ck, v); log(`  built ${t.name} (${t.pkg}): image ${h}`); return v;
}

// ------------------------------------------------------------------ sync
export async function sync(root, o = {}, { env = process.env, fetchImpl = globalThis.fetch, now = Date.now() } = {}) {
  const P = lanePaths(root); const cfg = await laneConfig(root);
  const srcs = [].concat(o.from || cfg.from || []).filter(Boolean);
  const source = o.source || cfg.source || (srcs.length ? null : null);
  if (!source && !srcs.length) throw new Error("exhumo quarantine sync needs --source trunk|buildpulse|datadog|buildkite|gitlab, or --from <list file | JUnit dir | recorded payload>");
  const allFlaky = !!(o["all-flaky"] ?? cfg.all_flaky);
  let got = [], used = source;
  if (srcs.length) for (const f of srcs) { const r = S.readSourceFile(resolve(root, f), { source, allFlaky }); got.push(...r.entries.map((e) => ({ ...e, _src: r.source }))); used = source || r.source; }
  else {
    const opts = { allFlaky, repository: o.repository || cfg.repository, collection: o.collection || cfg.collection, site: o.site || cfg.site, query: o.query || cfg.query, org: o.org || cfg.org, suite: o.suite || cfg.suite, base: o.base || cfg.base_url, project: o.project || cfg.project, pipeline: o.pipeline || cfg.pipeline, ref: o.ref || cfg.ref };
    if (o.request) return { dryRun: true, source, requests: [S.REQUESTS[source](opts)] };
    const r = await S.fetchSource(source, opts, { env, fetchImpl });
    got = r.entries.map((e) => ({ ...e, _src: source }));
  }
  // Go: map import paths / files to package directories of this checkout
  const mods = S.goModules(resolve(root));
  const unrunnable = [];
  for (const e of got) {
    if (e.lang === "go") {
      const g = S.resolveGoPkg(e, resolve(root), mods);
      if (g) { e.pkg = g.pkg; e.moduleRel = relative(resolve(root), g.moduleDir) || null; }
      else if (!e.image) { e.unrunnable = `package ${e.pkg || "?"} is not in this checkout (no go.mod maps it)`; unrunnable.push(e); }
    } else if (e.lang === "unknown") { e.unrunnable = "cannot tell the language of this test"; unrunnable.push(e); }
  }
  const st = Q.loadState(P.state) || Q.emptyState(o.repo || null, now);
  const bySrc = new Map(); for (const e of got) { const k = e._src; if (!bySrc.has(k)) bySrc.set(k, []); bySrc.get(k).push(e); }
  const merged = { added: 0, kept: 0, unlisted: 0 };
  for (const [src, es] of bySrc) { const m = Q.mergeEntries(st, es, { source: src, now }); merged.added += m.added; merged.kept += m.kept; merged.unlisted += m.unlisted; }
  if (!bySrc.size && used) { const m = Q.mergeEntries(st, [], { source: used, now }); merged.unlisted += m.unlisted; }
  for (const e of got) { const t = st.tests[Q.testKey(e)]; if (!t) continue; t.moduleDir = e.moduleRel || null; if (e.image) t.image = e.image; t.unrunnable = e.unrunnable || null; t.probed = null; }   // re-probed on the next run
  if (!o["dry-run"]) Q.saveState(P.state, st);
  return { source: used, tests: got.length, ...merged, unrunnable: unrunnable.map((e) => ({ name: e.name, pkg: e.pkg, why: e.unrunnable })), state: P.state, hunting: Q.hunting(st).length };
}

// ------------------------------------------------------------------ run
export async function runLane(root, o = {}, { env = process.env, now = () => Date.now(), log = say } = {}) {
  root = resolve(root);
  const P = lanePaths(root); const cfg = await laneConfig(root);
  const st = Q.loadState(P.state);
  if (!st) throw new Error(`no quarantine list yet: run exhumo quarantine sync first (${relative(process.cwd(), P.state) || P.state} is missing)`);
  const plan = o.plan || currentPlan({ env }); const lim = laneLimits(plan);
  const notices = [];
  const remote = (await import("./integrations/detect.mjs")).detectRepo(root, { env, git: o.git !== false }).remote;
  const repo = o.repo || st.repo || remote?.name || basename(root);
  st.repo ||= repo; if (o.repo) st.repoNamed = true;
  // only a real repository takes the plan's slot: one named with --repo, or with a git remote; never the demo
  const gate = repoGate(repo, plan, { env, register: !o["dry-run"], counted: !isDemo(root) && !!(o.repo || st.repoNamed || remote) });
  let preview = !!o["dry-run"];
  if (!gate.ok) { notices.push(gate.text); preview = true; }
  const asked = o.budget != null ? +o.budget : cfg.budget != null ? +cfg.budget : lim.seedsPerDay;
  const left = Math.max(0, lim.seedsPerDay - Q.usedToday(st, now()));
  const budget = Math.min(asked, left);
  if (asked > left) notices.push(upsell("quarantine.budget", plan, { done: `Today's ${plan.label} lane budget is ${lim.seedsPerDay} seeds (${Q.usedToday(st, now())} used): this run gets ${budget} of the ${asked} asked; the rest carries to tomorrow, no seed is skipped.` }).text);
  const only = o.schedules ? String(o.schedules).split(",") : cfg.schedules || null;
  const jobs = String(o.jobs || cfg.jobs || 2);
  const maxMin = +(o["max-minutes"] ?? cfg.max_minutes ?? 30);
  const deadline = now() + maxMin * 60e3;
  const keys = o.name ? Object.keys(st.tests).filter((k) => k.includes(String(o.name))) : null;   // --name: only tests whose key contains it
  const alloc = Q.allocate(st, budget, { minChunk: +(o["min-chunk"] || cfg.min_chunk || 4), only, keys });
  const runId = new Date(now()).toISOString().replace(/[-:]/g, "").slice(0, 15) + "-" + Math.random().toString(16).slice(2, 6);
  const res = { schema: LANE_SCHEMA, command: "quarantine run", run: runId, repo, plan: plan.id, preview, budget: { asked, granted: budget, perDay: lim.seedsPerDay, usedToday: Q.usedToday(st, now()) },
    planned: alloc.map((a) => ({ test: a.key, schedule: a.schedule, seeds: compact(a.seeds) })), hunts: [], captures: [], fixes: [], notices, state: P.state };
  if (preview) { res.text = laneText(res, st); return res; }
  const cache = new Map(); const envRun = { ...env, EXHUMO_FORMAT: "json" };
  const reps = Math.max(1, +(o["replay-reps"] ?? cfg.replay_reps ?? 2));
  for (const a of alloc) {
    const t = st.tests[a.key]; const sc = Q.scheduleOf(a.schedule);
    if (now() > deadline - 15e3) { res.hunts.push({ test: a.key, schedule: a.schedule, skipped: "wall-clock limit" }); continue; }
    if (t.status !== "hunting") { res.hunts.push({ test: a.key, schedule: a.schedule, skipped: "caught earlier in this run" }); continue; }   // its seeds stay untried
    const img = await imageFor(t, root, P, cache, { log, env: envRun, deadline });
    if (img.error) { t.lastError = img.error; res.hunts.push({ test: a.key, schedule: a.schedule, error: img.error }); log(`  ${t.name}: ${img.error}`); continue; }
    if (t.unrunnable) continue;
    if (t.lang === "go" && img.sha && t.probed !== img.sha) {
      // one probe run per new build: a quarantined name that matches no test would pass every seed and waste the budget
      const pd = join(P.dir, "probe"); rmSync(pd, { recursive: true, force: true });
      const pr = await run(["replay", img.path, "--seed", "1", "-o", pd, "--json", "--", ...testArgs(t), "-test.v"], { cwd: root, env: envRun, timeoutMs: Math.min(10 * 60e3, deadline - now()) });
      rmSync(pd, { recursive: true, force: true });
      if (/testing: warning: no tests to run/.test(pr.j?.output || "")) { t.unrunnable = `no test matches -test.run ${reRun(t.name)} in ${t.pkg} (renamed or removed?)`; res.hunts.push({ test: a.key, schedule: a.schedule, error: t.unrunnable }); log(`  ${t.name}: ${t.unrunnable}`); Q.saveState(P.state, st); continue; }
      if (pr.j) t.probed = img.sha;
    }
    const hd = join(P.hunts, slug(a.key), `${runId}-${a.schedule}`); rmSync(hd, { recursive: true, force: true });
    const args = ["hunt", img.path || img.dir, "--seeds", a.seeds.join(","), "-j", jobs, "-o", hd, "--rotate", "off", ...sc.args, ...(t.match ? ["--match", t.match] : []), "--json", "--", ...testArgs(t)];
    const r = await run(args, { cwd: root, env: envRun, timeoutMs: deadline - now() });
    const rows = readRows(join(hd, "results.jsonl"));
    const rec = Q.record(st, a.key, a.schedule, a.seeds, rows, { now: now(), run: runId });
    const h = { test: a.key, schedule: a.schedule, seeds: compact(a.seeds), ran: rec.ran, lost: rec.lost, failed: rec.captures.length, secs: Math.round(r.secs), ...(r.killed ? { stopped: "wall-clock limit" } : {}), ...(r.code === 3 && !rows.length ? { error: tail(r.j?.error || r.err) } : {}) };
    res.hunts.push(h);
    log(`  ${t.name} [${a.schedule}] seeds ${h.seeds}: ${rec.ran} run, ${rec.captures.length} failing${rec.lost ? `, ${rec.lost} lost (re-queued)` : ""}`);
    const runJson = existsSync(join(hd, "run.json")) ? JSON.parse(readFileSync(join(hd, "run.json"), "utf8")) : null;
    const imagePath = img.path || (runJson?.initrd ? resolve(hd, runJson.initrd) : null);
    for (const c of rec.captures) { c.hunt = relative(root, hd); c.image = imagePath ? relative(root, imagePath) : null; c.imageSha = img.sha || (imagePath && existsSync(imagePath) ? sha(imagePath).slice(0, 12) : null); c.replay = replayCmd(c.image || "<image>", c, t); }
    if (rec.captures.length) {
      const first = rec.captures[0];
      if (o.verify !== false) first.replayed = await replayCheck(t, first, root, envRun, deadline, reps);
      if (o.explain !== false && cfg.explain !== false && a.schedule === "default" && t.lang === "go") first.explained = await explainCapture(t, first, root, P, envRun, deadline, +(o["explain-budget"] || cfg.explain_budget || 60));
      else first.explained = { skipped: a.schedule !== "default" ? `explain reads exhumo-clock-1 seeds; this one is on ${sc.label}` : "explain is for Go images" };
      if (o.share !== false && cfg.share !== false) first.shared = await shareCapture(t, first, root, P, envRun, deadline);
      res.captures.push({ test: a.key, ...first, more: rec.captures.length - 1 });
    } else rmSync(hd, { recursive: true, force: true });
    Q.saveState(P.state, st);   // after every hunt: a killed job keeps what it did
  }
  // fixes: a caught test whose current build passes its captured seeds gets a certificate attempt
  if (o.certify !== false && cfg.certify !== false) for (const t of Object.values(st.tests).filter((x) => x.status === "caught" && x.lang === "go" && (keys ? keys.includes(x.key) : true))) {
    if (now() > deadline - 30e3) break;
    const img = await imageFor(t, root, P, cache, { log, env: envRun, deadline });
    const c0 = t.captures[0]; if (img.error || !img.path || !c0?.image || img.sha === c0.imageSha) continue;
    const f = await fixCheck(t, c0, img, root, P, envRun, deadline, log);
    t.fixChecks = [...(t.fixChecks || []).slice(-9), f];
    if (f.verdict === "proven") { t.status = "certified"; t.certified = f; }
    res.fixes.push({ test: t.key, ...f });
    Q.saveState(P.state, st);
  }
  st.runs = [...(st.runs || []).slice(-49), { id: runId, at: new Date(now()).toISOString(), seeds: res.hunts.reduce((a, h) => a + (h.ran || 0), 0), captures: res.captures.length, fixes: res.fixes.filter((f) => f.verdict === "proven").length }];
  Q.saveState(P.state, st);
  pruneImages(st, P);
  // outputs: the same result card as every other result (incident store -> dashboard, PR comment / issue, Slack)
  res.reports = await report(st, res, root, { send: !!o.send, pr: o.pr, env });
  res.ran = res.hunts.reduce((a, h) => a + (h.ran || 0), 0);
  res.text = laneText(res, st);
  return res;
}

const readRows = (f) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : []);
export function compact(seeds) {
  const s = [...seeds].sort((a, b) => a - b); const R = [];
  for (let i = 0; i < s.length; i++) { let j = i; while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++; R.push(i === j ? `${s[i]}` : `${s[i]}..${s[j]}`); i = j; }
  return R.join(",");
}

async function replayCheck(t, c, root, env, deadline, reps = 2) {
  if (!c.image) return { ok: false, why: "no image" };
  const r = await run(["replay", resolve(root, c.image), "--seed", String(c.seed), "--from", resolve(root, c.hunt), "--expect", c.hash, "--reps", String(reps), "--json", "--", ...testArgs(t)], { cwd: root, env, timeoutMs: Math.min(15 * 60e3, deadline - Date.now()) });
  const j = r.j || {};
  return { ok: r.code === 1 && j.hashMatches === true && j.repsIdentical !== false, reps, hash: j.hash || null, code: r.code, ...(r.code === 3 ? { why: tail(j.error || r.err) } : {}) };
}
async function explainCapture(t, c, root, P, env, deadline, budget) {
  const out = join(P.caught, slug(t.key), `explain-${c.seed}`);
  const r = await run(["explain", resolve(root, c.image), "--seed", String(c.seed), "--from", resolve(root, c.hunt), "--budget", String(budget), "-j", "2", "-o", out, "--json", "--", ...testArgs(t)], { cwd: root, env, timeoutMs: Math.min(20 * 60e3, deadline - Date.now()) });
  const j = r.j || {};
  if (r.code !== 0 && !j.rootCause && !j.victim) return { ok: false, why: tail(j.error || r.err) || `exit ${r.code}` };
  const v = j.victim || j.rootCause?.location || (j.rootCause?.location === null ? {} : j.rootCause) || {};
  return { ok: true, dir: relative(root, out), file: v.file || null, line: v.line || null, fn: v.fn || null, essential: j.essential ?? j.essentialJumps ?? null };
}
async function shareCapture(t, c, root, P, env, deadline) {
  const out = join(P.caught, slug(t.key), `capsule-${c.seed}`);
  const r = await run(["share", resolve(root, c.hunt), "--seed", String(c.seed), "-o", out, "--json"], { cwd: root, env, timeoutMs: Math.min(10 * 60e3, deadline - Date.now()) });
  if (r.code !== 0) return { ok: false, why: tail(r.j?.error || r.j?.text || r.err) || `exit ${r.code}` };
  return { ok: true, dir: relative(root, out), capsule: r.j?.capsule ? relative(root, resolve(r.j.capsule)) : null, url: r.j?.url || null };
}
async function fixCheck(t, c, img, root, P, env, deadline, log) {
  // the captured seeds on the current build, same schedule: all passing = a fix candidate
  const seeds = [...new Set(t.captures.filter((x) => x.schedule === c.schedule).map((x) => x.seed))].slice(0, 5);
  const hd = join(P.caught, slug(t.key), `fixcheck-${img.sha}`); rmSync(hd, { recursive: true, force: true });
  const r = await run(["hunt", img.path, "--seeds", seeds.join(","), "-j", "1", "-o", hd, "--rotate", "off", ...(Q.scheduleOf(c.schedule)?.args || []), "--json", "--", ...testArgs(t)], { cwd: root, env, timeoutMs: Math.min(10 * 60e3, deadline - Date.now()) });
  const rows = readRows(join(hd, "results.jsonl")); rmSync(hd, { recursive: true, force: true });
  const failing = rows.filter((x) => Q.defaultIsFail(x, t)).map((x) => x.seed);
  const base = { at: new Date().toISOString(), image: img.sha, seeds: compact(seeds) };
  if (rows.length < seeds.length) return { ...base, verdict: "inconclusive", why: `${rows.length}/${seeds.length} captured seeds ran${r.killed ? " (wall-clock limit)" : ""}` };
  if (failing.length) return { ...base, verdict: "still-failing", failing };
  log(`  ${t.name}: build ${img.sha} passes the captured seed${seeds.length > 1 ? "s" : ""} ${compact(seeds)}: certifying`);
  const out = join(P.caught, slug(t.key), `cert-${img.sha}`); rmSync(out, { recursive: true, force: true });
  const cr = await run(["certify", resolve(root, c.image), img.path, "--from", resolve(root, c.hunt), "-o", out, "--json", "--", ...testArgs(t)], { cwd: root, env, timeoutMs: Math.max(30e3, deadline - Date.now()) });
  // exit 2 = passes but not proven: a rare flake (1 failure in hundreds of seeds) needs many passing runs for a 95% bound
  const verdict = cr.code === 0 ? "proven" : cr.code === 1 ? "not-a-fix" : "not-proven";
  return { ...base, verdict, certificate: existsSync(join(out, "certificate.json")) ? relative(root, join(out, "certificate.json")) : null, level: cr.j?.level || cr.j?.claim?.text || null, fixedRuns: cr.j?.fixed?.runs ?? null, why: verdict === "proven" ? null : cr.j?.claim?.statement || tail(cr.j?.reason || cr.j?.error || cr.err) };
}

function pruneImages(st, P) {
  if (!existsSync(P.images)) return;
  const keep = new Set(Object.values(st.tests).flatMap((t) => (t.captures || []).map((c) => c.image && basename(c.image))));
  for (const d of readdirSync(P.images)) {
    const dir = join(P.images, d); let fs; try { fs = readdirSync(dir).filter((f) => f.endsWith(".cpio.gz")).map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t); } catch { continue; }
    fs.slice(1).filter((x) => !keep.has(x.f)).forEach((x) => rmSync(join(dir, x.f), { force: true }));   // the newest build and captured ones stay
  }
}

// ------------------------------------------------------------------ outputs (result cards)
export function laneIncident(t, st, c, { env = process.env } = {}) {
  const tries = Q.triedOf(t);
  const repoName = st.repo || null;
  return {
    schema: "exhumo.incident/1", id: "inc-" + createHash("sha256").update(`quarantine\0${repoName}\0${t.key}`).digest("hex").slice(0, 12),
    source: { system: "quarantine", kind: "test-failure", id: `${repoName}:${t.key}`, receivedAt: c.at },
    title: `${t.name} failed in ${t.pkg || t.file || "?"}${c.sig ? `: ${c.sig.slice(0, 160)}` : ""}`,
    repo: { name: repoName || undefined, commit: env.GITHUB_SHA || env.CI_COMMIT_SHA || undefined },
    test: { id: `${t.pkg || t.file || ""}/${t.name}`, pkg: t.pkg || undefined, name: t.name, file: t.file || undefined, runs: tries, failures: t.captures.length, lang: t.lang },
    timestamps: { occurred: c.at, firstSeen: t.added }, evidence: [], links: t.url && /^https:\/\//.test(t.url) ? [{ label: `${t.sources[0] || "flake tool"} test page`, url: t.url }] : [],
    tags: { "quarantine.source": t.sources.join(",") || "unlisted", "quarantine.schedule": c.schedule, "quarantine.after": `seed ${c.seed} of ${c.schedule}; ${t.caughtAfter ?? tries} seeds before it, over ${new Set((st.runs || []).map((r) => r.id)).size || 1} run(s)` },
  };
}
export function laneReport(t, st, opts = {}) {
  const c = t.captures[0]; if (!c) return null;
  const inc = laneIncident(t, st, c, opts);
  const ex = c.explained?.ok && c.explained.file ? { file: c.explained.file, line: c.explained.line, fn: c.explained.fn, report: c.explained.dir } : null;
  const cert = t.certified;
  const fixed = cert ? { scope: "local", seeds: cert.fixedRuns || 0, failed: 0, at: cert.at, commit: `build ${cert.image}` } : null;
  const status = fixed ? "fixed-and-proven" : ex ? "explained" : "reproduced";
  return { incident: inc, lookup: null, job: { kind: "quarantine", command: c.replay },
    result: { schema: "exhumo.result/1", status, seedMinutes: 0, finished: cert?.at || c.at, proof: { status, reproduced: { seed: c.seed, hash: c.hash, reps: c.replayed?.ok ? c.replayed.reps + 1 : 1, command: c.replay, signature: c.sig, failSeeds: t.captures.map((x) => x.seed) }, explained: ex, fixed } },
    quarantine: { key: t.key, schedule: c.schedule, capsule: c.shared?.ok ? c.shared.dir : null, certificate: cert?.certificate || null } };
}

async function report(st, res, root, { send = false, pr, env }) {
  const changed = new Set([...res.captures.map((c) => c.test), ...res.fixes.filter((f) => f.verdict === "proven").map((f) => f.test)]);
  if (!changed.size) return [];
  const { Store } = await import("./integrations/store.mjs"); const { loadConfig, plan: notifyPlan, send: sendReq } = await import("./integrations/notify.mjs");
  const store = new Store(root); const cfg = loadConfig(root); const out = [];
  for (const k of changed) {
    const r = laneReport(st.tests[k], st, { env }); if (!r) continue;
    if (pr) r.prNumber = +pr;
    store.putIncident(r.incident); store.put(r.incident.id, "job", r.job); store.put(r.incident.id, "result", r.result);
    store.event("job.result", r.incident.id, { status: "done", proof: r.result.proof.status, system: "quarantine" });
    const np = notifyPlan(r, cfg); const dry = cfg.notify.dry_run || !send;
    for (const q2 of np.requests) store.putNotify(r.incident.id, q2.target, { dryRun: dry || !!q2.gated, request: q2, at: new Date().toISOString() });
    if (!dry) for (const q2 of np.requests) { try { store.putNotify(r.incident.id, q2.target + ".sent", await sendReq(q2)); } catch (e) { store.putNotify(r.incident.id, q2.target + ".error", { error: e.message }); } }
    out.push({ incident: r.incident.id, status: r.result.proof.status, targets: np.requests.map((x) => x.target + (x.gated ? " (preview)" : "")), dryRun: dry });
  }
  return out;
}

/** The dashboard section "Caught from quarantine": the lane's state, read-only. */
export function dashboardSection(root) {
  const P = lanePaths(root); let st; try { st = Q.loadState(P.state); } catch { return null; }
  if (!st) return null;
  const T = Object.values(st.tests);
  return { tests: T.filter((t) => t.listed).length, hunting: T.filter((t) => t.listed && t.status === "hunting").length, seeds: T.reduce((a, t) => a + Q.triedOf(t), 0), today: Q.usedToday(st),
    caught: T.filter((t) => t.captures?.length).map((t) => { const c = t.captures[0]; return { test: t.name, where: t.pkg || t.file, source: t.sources.join(", ") || "unlisted", schedule: c.schedule, seed: c.seed, hash: c.hash, after: t.caughtAfter, at: c.at, status: t.status, replay: c.replay, capsule: c.shared?.ok ? c.shared.dir : null, certificate: t.certified?.certificate || null }; }).sort((a, b) => String(b.at).localeCompare(String(a.at))) };
}

// ------------------------------------------------------------------ status
export function status(root, { now = Date.now(), plan = currentPlan() } = {}) {
  const P = lanePaths(root); const st = Q.loadState(P.state);
  if (!st) return { schema: LANE_SCHEMA, command: "quarantine status", empty: true, state: P.state };
  const lim = laneLimits(plan);
  const tests = Object.values(st.tests).map((t) => ({ key: t.key, name: t.name, where: t.pkg || t.file, lang: t.lang, sources: t.sources, listed: t.listed, status: t.unrunnable ? "unrunnable" : t.status, why: t.unrunnable || t.lastError || null,
    rate: t.rate, seeds: Q.triedOf(t), schedules: Object.fromEntries(Object.entries(t.schedules || {}).map(([k, c]) => [k, { tried: Q.triedRanges(c), runs: c.runs, fails: c.fails, lost: c.lost.length, abandoned: c.abandoned }])),
    capture: t.captures[0] ? { seed: t.captures[0].seed, schedule: t.captures[0].schedule, hash: t.captures[0].hash, after: t.caughtAfter, replay: t.captures[0].replay, capsule: t.captures[0].shared?.dir || null } : null,
    certificate: t.certified?.certificate || null }));
  return { schema: LANE_SCHEMA, command: "quarantine status", repo: st.repo, plan: plan.id, today: { used: Q.usedToday(st, now), perDay: lim.seedsPerDay }, runs: (st.runs || []).length, tests, state: P.state };
}

export function statusText(s, { markdown = false } = {}) {
  if (s.empty) return `quarantine lane: no list yet. Start with: exhumo quarantine sync --source trunk (or --from flaky.txt | --from junit-reports/)\n`;
  const L = [];
  const caught = s.tests.filter((t) => t.capture), cert = s.tests.filter((t) => t.status === "certified");
  const head = `Quarantine lane${s.repo ? ` for ${s.repo}` : ""}: ${s.tests.filter((t) => t.listed).length} tests, ${caught.length} caught, ${cert.length} certified; today ${s.today.used}/${s.today.perDay} seeds (${s.plan}), ${s.runs} run(s)`;
  if (markdown) {
    L.push(`### ${head}`, "", "| test | source | seeds tried | status | seed / fingerprint |", "|---|---|---|---|---|");
    for (const t of s.tests) L.push(`| \`${t.name}\` (${t.where || "?"}) | ${t.sources.join(", ") || "unlisted"} | ${t.seeds}${Object.keys(t.schedules).length ? ` (${Object.entries(t.schedules).map(([k, c]) => `${k} ${c.runs}`).join(", ")})` : ""} | ${t.status}${t.why ? `: ${t.why}` : ""} | ${t.capture ? `${t.capture.seed} / \`${t.capture.hash}\` (${t.capture.schedule})` : ""} |`);
    for (const t of caught) L.push("", `**${t.name}**: replay it (same seed, same output, every time):`, "```sh", t.capture.replay, "```");
    return L.join("\n") + "\n";
  }
  L.push(head);
  for (const t of s.tests) L.push(`  ${t.status.padEnd(10)} ${t.name} (${t.where || "?"})  ${t.seeds} seeds${Object.keys(t.schedules).length ? ` [${Object.entries(t.schedules).map(([k, c]) => `${k}: ${c.tried || "-"}`).join("; ")}]` : ""}${t.capture ? `  caught: seed ${t.capture.seed} (${t.capture.schedule}) ${t.capture.hash} after ${t.capture.after} seeds` : ""}${t.why ? `  (${t.why})` : ""}`);
  for (const t of caught) L.push(`  replay ${t.name}: ${t.capture.replay}`);
  return L.join("\n") + "\n";
}

function laneText(r, st) {
  const L = [];
  if (r.preview) L.push(`quarantine run (preview: nothing run): ${r.planned.length} hunt(s) planned, ${r.budget.granted} seeds`);
  else L.push(`quarantine run ${r.run}: ${r.hunts.reduce((a, h) => a + (h.ran || 0), 0)} seeds over ${new Set(r.hunts.map((h) => h.test)).size} test(s) (budget ${r.budget.granted}; ${r.plan} plan, ${r.budget.perDay}/day)`);
  if (r.preview) for (const p of r.planned) L.push(`  ${st.tests[p.test]?.name || p.test} [${p.schedule}] seeds ${p.seeds}`);
  for (const c of r.captures) L.push(`  CAUGHT ${st.tests[c.test].name}: seed ${c.seed} (${c.schedule}) hash ${c.hash}${c.replayed ? (c.replayed.ok ? `, replayed ${c.replayed.reps}x with the same hash` : `, replay check failed${c.replayed.why ? `: ${c.replayed.why}` : ""}`) : ""}${c.explained?.ok && c.explained.file ? `, root cause ${c.explained.file}:${c.explained.line}` : ""}${c.shared?.ok ? `, capsule ${c.shared.dir}` : ""}\n    ${c.replay}`);
  for (const f of r.fixes) L.push(`  FIX ${st.tests[f.test].name}: ${f.verdict}${f.certificate ? ` (${f.certificate})` : ""}${f.why ? `: ${f.why}` : ""}`);
  for (const n of r.notices) L.push(`  plan: ${n}`);
  if (r.reports?.length) L.push(`  results: ${r.reports.map((x) => `${x.incident} -> ${x.targets.join(", ") || "dashboard"}${x.dryRun ? " (dry run)" : ""}`).join("; ")}`);
  return L.join("\n") + "\n";
}

// ------------------------------------------------------------------ CLI
export const HELP = `exhumo quarantine sync | run | status | release   (opt-in: the quarantine lane)

  exhumo quarantine sync --source trunk|buildpulse|datadog|buildkite|gitlab [--all-flaky] [--repository o/r]
        reads the tool's quarantine list (tokens from TRUNK_API_TOKEN, BUILDPULSE_API_TOKEN, DD_API_KEY + DD_APP_KEY,
        BUILDKITE_API_TOKEN, GITLAB_TOKEN) into .exhumo/quarantine/state.json. --request prints the request only.
  exhumo quarantine sync --from flaky.txt | --from junit-reports/ | --from payload.json [--source ...]
        a plain list (one test per line: ./pkg TestX, tests/test_a.py::test_b), JUnit / go test -json history of past
        CI runs (failed in some, passed in others = flaky), or a saved API payload
  exhumo quarantine run [--budget N] [-j 2] [--max-minutes 30] [--schedules default,explore,explore-pp,sick-gentle] [--name S]
              [--no-explain] [--no-share] [--no-certify] [--send] [--pr N] [--dry-run]
        gives each quarantined test its share of N seeds, schedules rotating, seeds never repeated; a failing seed is
        replayed, explained, shared as a capsule and reported (result card: PR comment or issue, Slack, dashboard);
        a caught test whose new build passes its seeds is certified (exhumo certify)
  exhumo quarantine status [--json | --markdown]
        tests, seeds tried per schedule, captures with their replay command, certificates, today's budget
  exhumo quarantine release <repo>
        frees that repository's slot on this machine (Free covers 1 repository; the demo and directories without a
        git remote never take it)
  Set up CI: exhumo connect quarantine [--ci github|gitlab] [--source trunk] (a scheduled job that keeps the state)`;

export async function cmdQuarantine({ pos, opt: o }) {
  const sub = pos[0]; const root = resolve(o.root || ".");
  const flag = (k) => o[k] === true || o[k] === "true";
  if (!sub || sub === "help" || o.help) return { code: 0, result: { help: HELP }, text: HELP };
  if (sub === "sync") {
    const r = await sync(root, { ...o, "all-flaky": flag("all-flaky") || undefined, request: flag("request"), "dry-run": flag("dry-run") });
    if (r.dryRun) return { code: 0, result: { schema: LANE_SCHEMA, command: "quarantine sync", ...r }, text: r.requests.map((x) => `${x.method} ${x.url}\n${Object.entries(x.headers).map(([k, v]) => `${k}: ${v}`).join("\n")}${x.body ? `\n\n${JSON.stringify(x.body, null, 1)}` : ""}`).join("\n\n") };
    const text = `quarantine sync (${r.source}): ${r.tests} test(s) listed, ${r.added} new, ${r.kept} known, ${r.unlisted} no longer listed; ${r.hunting} hunting${r.unrunnable.length ? `\n  not runnable here: ${r.unrunnable.map((u) => `${u.name} (${u.why})`).join("; ")}` : ""}\n  state: ${relative(process.cwd(), r.state) || r.state}${r.added ? "\nNext: exhumo quarantine run --budget 50" : ""}`;
    return { code: 0, result: { schema: LANE_SCHEMA, command: "quarantine sync", ...r }, text };
  }
  if (sub === "run") {
    const r = await runLane(root, { ...o, explain: !flag("no-explain") && undefined, share: !flag("no-share") && undefined, certify: !flag("no-certify") && undefined, send: flag("send"), "dry-run": flag("dry-run") });
    const { text, ...doc } = r;
    const zero = !r.preview && r.planned.length && !r.ran;
    return { code: zero ? 2 : 0, result: doc, text: text + (zero ? "no seed ran (see the errors above)\n" : "") };
  }
  if (sub === "status") {
    const s = status(root);
    return { code: 0, result: s, text: statusText(s, { markdown: flag("markdown") || o.as === "markdown" }) };
  }
  if (sub === "release") {
    const r = releaseRepo(pos[1]);
    const text = !pos[1] ? `quarantine release <repo>: repositories using the lane on this machine: ${r.repos.join(", ") || "none"}` : r.released ? `released ${r.released}: the next repository to run the lane takes its slot (its lane state in .exhumo/quarantine is kept)` : `${pos[1]} does not use the lane on this machine (${r.repos.join(", ") || "none does"})`;
    return { code: pos[1] && !r.released ? 1 : 0, result: { schema: LANE_SCHEMA, command: "quarantine release", ...r }, text };
  }
  throw new Error(`unknown quarantine command ${sub} (sync, run, status, release)`);
}

export { PLANS };
