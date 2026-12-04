// The quarantine lane (lib/quarantine*.mjs): source parsers on recorded payloads (no live API), paging with a stub
// fetch, seed bookkeeping (no seed twice, lost seeds re-queued, schedules rotating), end to end on stand-in images
// (test/fixtures/cert-engine.mjs: no guest) with capture -> replay -> result card -> fix -> certificate, plan
// notices (never errors), the CI snippets and the simulation. Runs in a few seconds.
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync, readdirSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import * as S from "../lib/quarantine-sources.mjs";
import * as Q from "../lib/quarantine-state.mjs";
import { simulate, bigHunt, pMiss } from "../lib/quarantine-sim.mjs";
import { githubQuarantineWorkflow, gitlabQuarantineJob } from "../lib/quarantine-ci.mjs";
import { laneReport, repoGate, dashboardSection } from "../lib/quarantine.mjs";
import { PLANS } from "../lib/plan.mjs";
import { parseYaml } from "../lib/integrations/yaml.mjs";
import { validate } from "../lib/integrations/incident.mjs";
import { markdown, slack } from "../lib/integrations/out/format.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FX = join(ROOT, "test/fixtures/quarantine");
const W = mkdtempSync(join(tmpdir(), "exhumo-quarantine-test-"));
let n = 0, failures = 0;
const check = (c, msg) => { n++; console.log(`${c ? "PASS" : "FAIL"} ${msg}`); if (!c) failures++; };
const env0 = { EXHUMO_EDITION: "hosted", EXHUMO_TEST_ENGINE: join(ROOT, "test/fixtures/cert-engine.mjs"), EXHUMO_HOME: join(W, "home"), EXHUMO_LICENSE: "", EXHUMO_REPO_VISIBILITY: "public", GITHUB_ACTIONS: "", GITLAB_CI: "", GITHUB_EVENT_PATH: "", FAKE_NONDET: "", TRUNK_API_TOKEN: "" };
const ex = (cwd, args, env = {}) => { const r = spawnSync(process.execPath, [join(ROOT, "bin/exhumo.mjs"), ...args], { cwd, encoding: "utf8", env: { ...process.env, ...env0, ...env } }); let j = null; try { j = JSON.parse(r.stdout); } catch {} return { ...r, j }; };
const img = (dir, name, doc) => { const f = join(dir, `${name}.cpio.gz`); writeFileSync(f, gzipSync(Buffer.from(JSON.stringify({ name, ...doc })))); return f; };

// ---- 1. parsers: one recorded payload per tool (field names from the public API docs, values synthetic)
{
  const t = S.readSourceFile(join(FX, "trunk-v2-page1.json"));
  check(t.source === "trunk" && t.entries.length === 1 && t.entries[0].name === "TestWatchVictims" && t.entries[0].pkg === "./server/storage/mvcc" && t.entries[0].rate === 0.004 && t.next === "c2", "Trunk v2 /v2/tests: Go test, package from its file, failure rate, next cursor");
  const t1 = S.readSourceFile(join(FX, "trunk-v1.json"));
  check(t1.entries[0].lang === "python" && t1.entries[0].name === "tests/test_client.py::test_reconnect", "Trunk v1 list-quarantined-tests: pytest node id from file + name");
  const bp = S.readSourceFile(join(FX, "buildpulse.json"));
  check(bp.source === "buildpulse" && bp.entries.map((e) => e.lang).join(",") === "go,node" && bp.entries[1].file === "test/upload.test.js", "BuildPulse /api/v1/flaky/tests: a Go and a Node.js test");
  const dd = S.readSourceFile(join(FX, "datadog.json"));
  check(dd.source === "datadog" && dd.entries.length === 1 && dd.entries[0].name === "TestHooks_OnCodeChangeV2" && dd.entries[0].rate === 0.11 && /wrong code change/.test(dd.entries[0].signature), "Datadog flaky-test-management: quarantined only by default (active and fixed left out), rate and error message");
  const dd2 = S.parseDatadog(JSON.parse(readFileSync(join(FX, "datadog.json"), "utf8")), { allFlaky: true });
  check(dd2.entries.length === 2 && !dd2.entries.some((e) => e.name === "TestOld"), "Datadog --all-flaky: active ones too, never fixed ones");
  const bk = S.readSourceFile(join(FX, "buildkite-muted.json"));
  check(bk.source === "buildkite" && bk.entries[0].pkg === "./internal/queue" && bk.entries[0].quarantined, "Buildkite Test Engine muted tests");
  const gl = S.readSourceFile(join(FX, "gitlab-test-report.json"));
  check(gl.source === "gitlab" && gl.entries.length === 1 && gl.entries[0].name === "TestBalancerSwitch" && gl.entries[0].fails === 3, "GitLab test report: only tests with recent failures on the default branch");
  const li = S.readSourceFile(join(FX, "flaky.txt"));
  check(li.entries.length === 5 && li.entries[0].rate === 0.002 && li.entries[1].pkg === "github.com/acme/svc/internal/cache" && li.entries[2].lang === "python" && li.entries[3].lang === "node" && li.entries[4].pkg === ".", "plain list: ./pkg TestX, import.path.TestX, pytest id, node file, bare TestX");
  const ju = S.readSourceFile(join(FX, "junit"));
  check(ju.source === "junit" && ju.entries.length === 1 && ju.entries[0].name === "TestDrainConcurrent" && ju.entries[0].runs === 3 && ju.entries[0].fails === 1 && /drained 9 of 10/.test(ju.entries[0].signature), "JUnit history: failed 1 of 3 runs = flaky; always passing tests are not");
}

// ---- 2. live sources are only ever called through fetchImpl: a stub serves the recorded pages
{
  const seen = [];
  const pages = { "": "trunk-v2-page1.json", c2: "trunk-v2-page2.json" };
  const fetchImpl = async (url, init) => { seen.push({ url, init }); const c = new URL(url).searchParams.get("cursor") || ""; return { ok: true, status: 200, json: async () => JSON.parse(readFileSync(join(FX, pages[c]), "utf8")) }; };
  const r = await S.fetchSource("trunk", {}, { env: { TRUNK_API_TOKEN: "tk_secret_123" }, fetchImpl });
  check(r.entries.length === 2 && r.pages === 2 && seen[1].url.includes("cursor=c2") && seen[0].init.headers.Authorization === "Bearer tk_secret_123" && seen[0].url.includes("quarantineState=quarantined"), "Trunk: two pages followed by cursor, token in the header");
  check(!JSON.stringify(r.requests).includes("tk_secret_123") && JSON.stringify(r.requests).includes("${TRUNK_API_TOKEN}"), "requests kept for the record name the variable, never the token");
  let err = ""; try { await S.fetchSource("trunk", {}, { env: {}, fetchImpl }); } catch (e) { err = e.message; }
  check(/TRUNK_API_TOKEN is not set/.test(err), "a missing token is named in the error");
  const dreq = S.datadogRequest({ site: "datadoghq.eu" });
  check(dreq.method === "POST" && dreq.url === "https://api.datadoghq.eu/api/v2/test/flaky-test-management/tests" && dreq.body.data.type === "search_flaky_tests_request" && /flaky_test_state:quarantined/.test(dreq.body.data.attributes.filter.query), "Datadog request: POST search, site host, quarantined filter");
  const glSeen = [];
  const glFetch = async (url) => { glSeen.push(url); return { ok: true, status: 200, json: async () => (/pipelines\/latest/.test(url) ? { id: 4242 } : JSON.parse(readFileSync(join(FX, "gitlab-test-report.json"), "utf8"))) }; };
  const g = await S.fetchSource("gitlab", { project: "acme/rpc", ref: "main" }, { env: { GITLAB_TOKEN: "glpat-x" }, fetchImpl: glFetch });
  check(g.entries.length === 1 && /pipelines\/latest\?ref=main/.test(glSeen[0]) && /pipelines\/4242\/test_report/.test(glSeen[1]), "GitLab: latest default-branch pipeline, then its test report");
  const bpq = S.buildpulseRequest({ repository: "acme/svc" });
  check(bpq.url === "https://platform.buildpulse.io/api/v1/flaky/tests?repository=acme%2Fsvc&limit=100", "BuildPulse request: repository and page size");
}

// ---- 3. Go packages map to this checkout through its go.mod files (multi-module repos too)
{
  const R = join(W, "mono"); mkdirSync(join(R, "server/storage/mvcc"), { recursive: true });
  writeFileSync(join(R, "go.mod"), "module go.etcd.io/etcd/v3\n"); writeFileSync(join(R, "server/go.mod"), "module go.etcd.io/etcd/server/v3\n");
  const mods = S.goModules(R);
  const a = S.resolveGoPkg({ lang: "go", pkg: "go.etcd.io/etcd/server/v3/storage/mvcc" }, R, mods);
  const b = S.resolveGoPkg({ lang: "go", pkg: "./server/storage/mvcc" }, R, mods);
  check(a?.moduleDir === join(R, "server") && a.pkg === "./storage/mvcc" && b?.moduleDir === join(R, "server") && b.pkg === "./storage/mvcc", "import path and file path both resolve to the inner module's package");
  check(S.resolveGoPkg({ lang: "go", pkg: "github.com/other/repo/x" }, R, mods) === null, "a package of another repository is not runnable here");
}

// ---- 4. seeds: handed out in order per schedule, never twice; lost seeds first next time; rotation
{
  const st = Q.emptyState("r", 0);
  Q.mergeEntries(st, [{ lang: "go", name: "TestA", pkg: "./a" }, { lang: "go", name: "TestB", pkg: "./b" }], { source: "list", now: 0 });
  const p1 = Q.allocate(st, 24, { minChunk: 4 });
  check(p1.length === 6 && p1.every((x) => x.seeds.length === 4) && new Set(p1.map((x) => x.schedule)).size === 3, "24 seeds over 2 tests: 4 per (test, schedule), the three schedules");
  const kA = Q.testKey({ lang: "go", name: "TestA", pkg: "./a" });
  for (const x of p1) Q.record(st, x.key, x.schedule, x.seeds, x.seeds.filter((s) => !(x.key === kA && x.schedule === "explore" && s === 3)).map((seed) => ({ seed, status: "ok", hash: "h" })), { now: 1 });
  const a = st.tests[kA];
  check(a.schedules.explore.lost.length === 1 && a.schedules.explore.lost[0].seed === 3 && a.schedules.explore.next === 5 && Q.triedRanges(a.schedules.explore) === "1..2,4", "a seed without a result is lost, not counted as tried (tried 1..2,4)");
  const p2 = Q.allocate(st, 24, { minChunk: 4 });
  const ex2 = p2.find((x) => x.key === kA && x.schedule === "explore");
  check(ex2 && ex2.seeds[0] === 3 && ex2.seeds.slice(1).join(",") === "5,6,7", "next run: the lost seed first, then fresh ones (3,5,6,7)");
  const all = [...p1, ...p2].filter((x) => x.key === kA && x.schedule === "default").flatMap((x) => x.seeds);
  check(new Set(all).size === all.length, "no seed handed out twice on the same schedule");
  Q.record(st, ex2.key, ex2.schedule, ex2.seeds, [], { now: 2 });
  check(st.tests[kA].schedules.explore.abandoned === 1 && !st.tests[kA].schedules.explore.lost.some((l) => l.seed === 3), "a seed lost twice is dropped and counted (abandoned), not retried forever");
  const one = Q.allocate(st, 5, { minChunk: 4 });
  check(one.length === 1 && one[0].seeds.length === 5, "a budget smaller than one chunk per test goes to the test with the fewest seeds");
  const rec = Q.record(st, kA, "default", [9], [{ seed: 9, status: "FAIL", hash: "abc", sig: "panic: x" }], { now: 3 });
  check(rec.captures.length === 1 && st.tests[kA].status === "caught" && !Q.allocate(st, 50).some((x) => x.key === kA), "a failing seed is a capture; a caught test gets no more hunting budget");
  Q.mergeEntries(st, [{ lang: "go", name: "TestB", pkg: "./b" }], { source: "list", now: 4 });
  check(st.tests[kA].listed === false && st.tests[kA].captures.length === 1, "unlisted by the source: kept with its seeds and capture, not hunted");
}

// ---- 5. end to end on stand-in images: sync a list, run, capture, replay, card, fix, certificate
{
  const R = join(W, "repo"); mkdirSync(R, { recursive: true });
  spawnSync("git", ["init", "-q"], { cwd: R }); spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/svc.git"], { cwd: R });
  mkdirSync(join(R, ".exhumo"), { recursive: true });
  writeFileSync(join(R, ".exhumo/config.yml"), "notify:\n  dry_run: true\n  on: [reproduced, explained, fixed-and-proven]\n  slack:\n    webhook_url_env: SLACK_WEBHOOK_URL\n  github:\n    token_env: GITHUB_TOKEN\n");
  img(R, "buggy", { fail: [17], panic: "send on closed channel" }); img(R, "steady", { fail: [] });
  writeFileSync(join(R, "flaky.txt"), "./queue TestDrain # image=buggy.cpio.gz\n./cache TestEvict # image=steady.cpio.gz\n");
  const s1 = ex(R, ["quarantine", "sync", "--from", "flaky.txt", "--json"]);
  check(s1.status === 0 && s1.j?.added === 2 && s1.j.hunting === 2, `sync --from list: 2 tests hunting (exit ${s1.status} ${s1.stderr.slice(-200)})`);
  const r1 = ex(R, ["quarantine", "run", "--budget", "24", "--no-explain", "--no-share", "--replay-reps", "1", "--json"]);
  const st1 = JSON.parse(readFileSync(join(R, ".exhumo/quarantine/state.json"), "utf8"));
  const kD = Object.keys(st1.tests).find((k) => k.includes("TestDrain"));
  check(r1.status === 0 && r1.j?.ran === 24 && !r1.j.captures.length && st1.tests[kD].schedules.default.next === 5, `run 1: 24 seeds, nothing failing yet (seed 17 not reached) (exit ${r1.status} ${(r1.stderr || "").slice(-300)})`);
  // budget accumulates: the next runs continue where the last stopped
  let caught = null;
  for (let i = 0; i < 12 && !caught; i++) { const r = ex(R, ["quarantine", "run", "--budget", "24", "--no-explain", "--no-share", "--replay-reps", "1", "--json"]); caught = r.j?.captures?.[0] || null; }
  const st2 = JSON.parse(readFileSync(join(R, ".exhumo/quarantine/state.json"), "utf8"));
  check(caught && caught.seed === 17 && caught.replayed?.ok === true && st2.tests[kD].status === "caught", `seed 17 caught after a few runs, replayed with the same hash (${JSON.stringify(caught && { seed: caught.seed, schedule: caught.schedule, replayed: caught.replayed })})`);
  const allSeeds = Object.values(st2.tests[kD].schedules).reduce((a, c) => a + c.runs, 0);
  check(caught && caught.nthSeed < allSeeds + 1 && Object.values(st2.tests[kD].schedules).every((c) => c.lost.length === 0), "every planned seed has a result (no lost seeds); none run twice");
  const incDir = join(R, ".exhumo/incidents"); const ids = existsSync(incDir) ? readdirSync(incDir).filter((x) => x.startsWith("inc-")) : [];
  const inc = ids.length ? JSON.parse(readFileSync(join(incDir, ids[0], "incident.json"), "utf8")) : null;
  const res = ids.length ? JSON.parse(readFileSync(join(incDir, ids[0], "result.json"), "utf8")) : null;
  check(ids.length === 1 && inc.source.system === "quarantine" && !validate(inc).length && res.proof.status === "reproduced" && res.proof.reproduced.hash === caught?.hash, "the capture is an incident (source quarantine) with its proof: the dashboard reads it");
  const nf = ids.length ? readdirSync(join(incDir, ids[0], "notify")) : [];
  const gh = nf.includes("github.json") ? JSON.parse(readFileSync(join(incDir, ids[0], "notify/github.json"), "utf8")) : null;
  check(nf.includes("slack.json") && gh?.dryRun === true && /Caught from quarantine/.test(gh.request.body.body) && /exhumo replay/.test(gh.request.body.body) && /issues$/.test(gh.request.url), "result card built for Slack and GitHub (an issue: no PR), dry run, with the replay command and the quarantine row");
  const st = ex(R, ["quarantine", "status"]);
  check(st.status === 0 && /1 caught/.test(st.stdout) && /replay TestDrain: exhumo replay/.test(st.stdout), "status: caught test with its replay command");
  const ag = ex(R, ["quarantine", "status", "--format", "agent"]);
  check(/^VERDICT: CAUGHT: 1 quarantined test/m.test(ag.stdout) && /^REPRO: exhumo replay \S+ --seed 17 .*--format agent -- -test\.run/m.test(ag.stdout) && /^FINGERPRINT: seed=17 hash=/m.test(ag.stdout), "status --format agent: CAUGHT, the replay command, the fingerprint");
  const md = ex(R, ["quarantine", "status", "--markdown"]);
  check(/^### Quarantine lane/m.test(md.stdout) && /\| `TestDrain`/.test(md.stdout), "status --markdown: the job summary table");
  const dash = dashboardSection(R);
  check(dash && dash.caught.length === 1 && dash.caught[0].seed === 17 && dash.tests === 2, "dashboard section: one caught from quarantine");
  // a rare flake's fix cannot be proven from 1 failing seed: certify says "passes, not proven" (exit 2), the lane keeps it caught
  img(R, "fixed", { fail: [] });
  writeFileSync(join(R, "flaky.txt"), "./queue TestDrain # image=fixed.cpio.gz\n./cache TestEvict # image=steady.cpio.gz\n");
  ex(R, ["quarantine", "sync", "--from", "flaky.txt"]);
  const r3 = ex(R, ["quarantine", "run", "--budget", "8", "--no-explain", "--no-share", "--replay-reps", "1", "--json"]);
  const fx = r3.j?.fixes?.[0];
  const st3 = JSON.parse(readFileSync(join(R, ".exhumo/quarantine/state.json"), "utf8"));
  check(fx && fx.verdict === "not-proven" && /NOT proven/.test(fx.why) && st3.tests[kD].status === "caught", `rare flake, fixed build passes its seed: certificate says not proven, test stays caught (${fx?.verdict})`);
  // a frequent one: caught on the first run, the fixed build is certified and the same incident climbs to fixed with proof
  img(R, "hot", { rate: 0.9 }); img(R, "hotfix", { fail: [] });
  writeFileSync(join(R, "flaky.txt"), "./queue TestDrain # image=fixed.cpio.gz\n./cache TestEvict # image=steady.cpio.gz\n./pool TestHot # image=hot.cpio.gz\n");
  ex(R, ["quarantine", "sync", "--from", "flaky.txt"]);
  const rh = ex(R, ["quarantine", "run", "--budget", "12", "--no-explain", "--no-share", "--replay-reps", "1", "--name", "TestHot", "--json"]);
  writeFileSync(join(R, "flaky.txt"), "./queue TestDrain # image=fixed.cpio.gz\n./cache TestEvict # image=steady.cpio.gz\n./pool TestHot # image=hotfix.cpio.gz\n");
  ex(R, ["quarantine", "sync", "--from", "flaky.txt"]);
  const rf = ex(R, ["quarantine", "run", "--budget", "4", "--no-explain", "--no-share", "--replay-reps", "1", "--name", "TestHot", "--json"]);
  const hf = rf.j?.fixes?.find((f) => f.test.includes("TestHot"));
  const stH = JSON.parse(readFileSync(join(R, ".exhumo/quarantine/state.json"), "utf8")); const kH = Object.keys(stH.tests).find((k) => k.includes("TestHot"));
  check(rh.j?.captures?.length === 1 && hf?.verdict === "proven" && stH.tests[kH].status === "certified" && existsSync(join(R, hf.certificate)), `frequent flake: caught, then certified on the fixed build (${hf?.verdict} ${hf?.why || ""})`);
  const hid = readdirSync(incDir).filter((x) => x.startsWith("inc-")).find((x) => JSON.parse(readFileSync(join(incDir, x, "incident.json"), "utf8")).test.name === "TestHot");
  check(hid && JSON.parse(readFileSync(join(incDir, hid, "result.json"), "utf8")).proof.status === "fixed-and-proven", "its incident climbs to fixed with proof (same id: the card updates)");
  // plan notices: today's budget on Free
  const r4 = ex(R, ["quarantine", "run", "--budget", "1000", "--no-explain", "--no-share", "--replay-reps", "1", "--json"]);
  check(r4.status === 0 && r4.j?.budget.granted <= PLANS.free.quarantine.seedsPerDay && r4.j.notices.some((x) => /Team plan .*adds 3,000 quarantine seeds a day/.test(x)), "asking more than the Free daily budget: a notice, the run goes on with what is left");
  // a second repository on Free: preview, exit 0
  const R2 = join(W, "repo2"); mkdirSync(R2, { recursive: true }); writeFileSync(join(R2, "flaky.txt"), "./x TestY # image=../repo/buggy.cpio.gz\n");
  ex(R2, ["quarantine", "sync", "--from", "flaky.txt"]);
  const r5 = ex(R2, ["quarantine", "run", "--budget", "8", "--json", "--repo", "acme/other"]);
  check(r5.status === 0 && r5.j?.preview === true && r5.j.planned.length > 0 && r5.j.notices.some((x) => /25 repositories/.test(x)), "a second repository on Free: the seeds are planned and shown, a notice, exit 0");
  // a directory without a git remote (a scratch copy, the demo) never takes the Free slot
  const R3 = join(W, "scratch"); mkdirSync(R3, { recursive: true }); writeFileSync(join(R3, "flaky.txt"), "./x TestY # image=../repo/buggy.cpio.gz\n");
  ex(R3, ["quarantine", "sync", "--from", "flaky.txt"]);
  const r7 = ex(R3, ["quarantine", "run", "--budget", "4", "--json", "--dry-run"]);
  check(r7.status === 0 && r7.j && !r7.j.notices.some((x) => /repositories/.test(x)), "a directory without a git remote: not counted against the 1-repository Free limit");
  const team = repoGate("acme/other", { ...PLANS.team }, { env: { EXHUMO_HOME: join(W, "home") }, register: false });
  check(team.ok, "the same repository on Team: allowed");
  // a run where nothing can run exits non-zero (a CI job must not pass silently)
  writeFileSync(join(R2, "flaky.txt"), "./x TestZ # image=missing.cpio.gz\n");
  ex(R2, ["quarantine", "sync", "--from", "flaky.txt"]);
  const r6 = ex(R2, ["quarantine", "run", "--budget", "8", "--json", "--repo", "acme/svc", "--name", "TestZ"]);
  check(r6.status !== 0, `0 seeds run: non-zero exit (${r6.status})`);
  const rl = ex(R2, ["quarantine", "release", "acme/svc", "--json"]), rl2 = ex(R2, ["quarantine", "release", "acme/svc", "--json"]);
  check(rl.status === 0 && rl.j?.released === "acme/svc" && rl2.status === 1, "quarantine release frees the slot (a second release: nothing to free, exit 1)");
}

// ---- 6. the card wording: a report built from the lane state
{
  const st = Q.emptyState("acme/svc", 0); Q.mergeEntries(st, [{ lang: "go", name: "TestA", pkg: "./a", sourceId: "1" }], { source: "trunk", now: 0 });
  const k = Object.keys(st.tests)[0]; Q.record(st, k, "explore-pp", [1, 2, 3], [{ seed: 1, status: "ok" }, { seed: 2, status: "ok" }, { seed: 3, status: "FAIL", hash: "deadbeef0001", sig: "panic: boom" }], { now: 5 });
  st.tests[k].captures[0].replay = "exhumo replay img --seed 3 --clock explore --pp p=0.1,qmax=5000,jump=4 --expect deadbeef0001 -- -test.run ^TestA$";
  const r = laneReport(st.tests[k], st, { env: {} });
  const m = markdown(r), sl = slack(r);
  check(!validate(r.incident).length && /Caught from quarantine \| trunk list; seed 3 of explore-pp/.test(m) && /--pp p=0\.1/.test(m) && JSON.stringify(sl).includes("Caught from quarantine"), "PR / issue markdown and Slack carry the capture: schedule, seed, replay with --pp");
}

// ---- 7. CI snippets (exhumo connect quarantine)
{
  const gh = parseYaml(githubQuarantineWorkflow({ source: "trunk", budget: 150 }));
  const steps = gh.jobs.quarantine.steps;
  check(gh.on.schedule && steps.some((s) => s.uses === "actions/cache/restore@v4") && steps.some((s) => s.uses === "actions/cache/save@v4" && s.if === "always()") && steps.some((s) => /quarantine run --budget 150/.test(s.run || "")) && steps.some((s) => s.env?.TRUNK_API_TOKEN), "GitHub workflow: schedule, state restored and saved (always), budget, token from secrets");
  check(/head_repository\.full_name == github\.repository/.test(gh.jobs.quarantine.if), "workflow_run trigger: never for a fork's code");
  const gl = parseYaml(gitlabQuarantineJob({ source: "gitlab" }));
  check(gl["exhumo-quarantine"].cache.paths[0] === ".exhumo/quarantine/" && gl["exhumo-quarantine"].script.some((x) => /--pipeline latest/.test(x)), "GitLab job: cache keeps the state, sync reads the latest test report");
  const C = join(W, "conn"); mkdirSync(C, { recursive: true }); spawnSync("git", ["init", "-q"], { cwd: C });
  const c = ex(C, ["connect", "quarantine", "--source", "buildpulse", "--no-login"]);
  check(c.status === 0 && existsSync(join(C, ".github/workflows/exhumo-quarantine.yml")) && /BUILDPULSE_API_TOKEN/.test(c.stdout), "exhumo connect quarantine writes the workflow and names the secret to add");
  const p = ex(C, ["connect", "quarantine", "--print", "--source", "junit"]);
  check(/gh run download/.test(p.stdout) && /sync --from junit-history/.test(p.stdout), "connect quarantine --print --source junit: downloads past JUnit artifacts (GitHub has no flaky-test API)");
}

// ---- 8. simulation: the lane's own policy over measured outcomes
{
  check(Math.abs(pMiss(100, 1, 50) - 0.5) < 1e-12 && pMiss(100, 0, 100) === 1 && pMiss(10, 1, 10) === 0, "hypergeometric miss probability");
  const M = { flaky: { default: { seeds: [...Array(200)].map((_, i) => i + 1), fail: new Set([150]) }, explore: { seeds: [...Array(200)].map((_, i) => i + 1), fail: new Set() } } };
  const sim = simulate(M, { perDay: 20, days: 30 });
  check(sim.caughtDay.flaky != null && sim.drawn.flaky.default >= 150, `rotation + accumulation reaches seed 150 of the default schedule (caught day ${sim.caughtDay.flaky})`);
  const b = bigHunt(M, { total: 100 });
  check(b.flaky.caught === false && Math.abs(b.flaky.p - 0.5) < 1e-12, "one hunt of 100 seeds misses it (p = 0.5 over seed orders)");
}

rmSync(W, { recursive: true, force: true });
console.log(`\n${n - failures}/${n} passed`);
process.exit(failures ? 1 : 0);
