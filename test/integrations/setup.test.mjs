// exhumo connect (detection, files, credentials outside the repo), plans and their gates, and the Dashboard page
// served by `exhumo ui`. Offline: temp dirs, a fake terminal, and 127.0.0.1 servers these tests start.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync, sign } from "node:crypto";
import { request } from "node:http";
import { spawnSync } from "node:child_process";
import { detectRepo, parseRemote, testWorkflows } from "../../lib/integrations/detect.mjs";
import { connect, overview, overviewText, setNotify, SETUPS } from "../../lib/integrations/setup.mjs";
import { loadCredentials, saveCredentials, sendEnv, credentialsPath } from "../../lib/integrations/credentials.mjs";
import { loadConfig, plan as notifyPlan } from "../../lib/integrations/notify.mjs";
import { parseYaml } from "../../lib/integrations/yaml.mjs";
import { DEFAULT_CONFIG } from "../../lib/integrations/notify.mjs";
import { verifyLicense, currentPlan, allows, upsell, certifyGate, planText, PLANS, FEATURES, LICENSE_KEYS } from "../../lib/plan.mjs";
// these tests exercise the hosted plan model (Free / Team / Business); the open-source build has no gates
process.env.EXHUMO_EDITION = "hosted";
import { dashboardModel } from "../../lib/integrations/dashboard-view.mjs";
import { sampleRecords } from "../../lib/integrations/sample.mjs";
import { localRecords } from "../../lib/integrations/local-records.mjs";
import { cardHtml, cardModel } from "../../lib/integrations/out/card.mjs";
import { createUiServer } from "../../lib/ui-server.mjs";
import { Workspace } from "../../lib/ui-data.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const base = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();
const tmp = () => mkdtempSync(join(base, "exhumo-setup-"));
const fakeIo = (answers) => { const said = []; return { said, io: { say: (s) => said.push(s), secret: async () => answers.shift() } }; };
const SECRETISH = /(hooks\.slack\.com\/services\/T|tok-secret|xoxb-|ghp_|glpat-|lin_api_)/;

function repo({ gh = true, gl = false, go = true } = {}) {
  const r = tmp();
  if (go) writeFileSync(join(r, "go.mod"), "module example.com/acme/edge\n\ngo 1.24\n");
  if (gh) { mkdirSync(join(r, ".github", "workflows"), { recursive: true }); writeFileSync(join(r, ".github", "workflows", "test.yml"), "name: Tests\non: [pull_request]\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: go test ./...\n"); }
  if (gl) writeFileSync(join(r, ".gitlab-ci.yml"), "test:\n  script: [go test ./...]\n");
  return r;
}
const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));

test("detect: CI from the CI's own environment first, then from files, then from the remote", () => {
  const r = repo({ gh: true, gl: true });
  try {
    assert.equal(detectRepo(r, { env: {}, git: false }).ci, "github-actions");
    assert.equal(detectRepo(r, { env: { GITLAB_CI: "true" }, git: false }).ci, "gitlab-ci");
    assert.deepEqual(detectRepo(r, { env: {}, git: false }).langs, ["go"]);
    assert.deepEqual(testWorkflows(r).map((w) => w.name), ["Tests"]);
    assert.deepEqual(parseRemote("git@github.com:acme/edge.git"), { host: "github", server: "github.com", url: "https://github.com/acme/edge", name: "acme/edge" });
    assert.equal(parseRemote("https://oauth2:secret@gitlab.example.com/grp/sub/proj.git").name, "grp/sub/proj");
    assert.ok(!JSON.stringify(parseRemote("https://oauth2:secret@gitlab.example.com/grp/proj.git")).includes("secret"), "credentials in a remote URL are dropped");
  } finally { rmSync(r, { recursive: true, force: true }); }
});

test("connect github: one command writes the workflow (following the repo's test workflow) and the config; no secret", async () => {
  const r = repo(); const home = tmp();
  try {
    const env = { EXHUMO_HOME: home };
    const out = await connect("github", { root: r, o: { git: false, "no-login": true }, env });
    assert.deepEqual(out.files.map((f) => [f.path, f.action]), [[".github/workflows/exhumo.yml", "created"], [".exhumo/config.yml", "created"], [".exhumo/.gitignore", "created"]]);
    const wf = readFileSync(join(r, ".github", "workflows", "exhumo.yml"), "utf8");
    assert.match(wf, /workflows: \["Tests"\]/); assert.match(wf, /checks: write/); assert.match(wf, /check-runs/); assert.match(wf, /permissions: \{\}/);
    const cfg = loadConfig(r); assert.deepEqual(cfg.notify.targets.github, { token_env: "GITHUB_TOKEN", check_run: true }); assert.equal(cfg.notify.dry_run, false);
    assert.equal(out.secrets.length, 0);
    const again = await connect("github", { root: r, o: { git: false, "no-login": true }, env });
    assert.match(again.files[0].action, /kept/, "an existing workflow is never overwritten without --force");
    assert.match(readFileSync(join(r, ".exhumo", ".gitignore"), "utf8"), /^\*$/m);
  } finally { rmSync(r, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
});

test("connect slack / jira: credentials go to ~/.exhumo/credentials.json (0600), the repo only names variables", async () => {
  const r = repo(); const home = tmp();
  try {
    const env = { EXHUMO_HOME: home, EXHUMO_EDITION: "hosted" };
    const a = fakeIo(["https://hooks.slack.com/services/T0/B0/xyz"]);
    const s = await connect("slack", { root: r, o: { git: false }, env, io: a.io });
    assert.deepEqual(s.secrets, ["SLACK_WEBHOOK_URL"]); assert.equal(s.gated.length, 0, "Slack is on Free");
    const b = fakeIo(["tok-secret"]);
    const j = await connect("jira", { root: r, o: { git: false, site: "https://acme.atlassian.net", project: "PLAT", email: "bot@acme.test" }, env, io: b.io });
    assert.deepEqual(j.secrets.sort(), ["JIRA_API_TOKEN", "JIRA_EMAIL"]);
    assert.equal(j.gated.length, 1); assert.match(j.gated[0].text, /previews .* work on every plan/); assert.match(j.gated[0].text, /Team/);
    const f = credentialsPath(env); assert.equal((statSync(f).mode & 0o777).toString(8), "600");
    assert.equal(loadCredentials({ env }).JIRA_API_TOKEN, "tok-secret");
    assert.equal(sendEnv({ ...env, JIRA_API_TOKEN: "from-ci" }).JIRA_API_TOKEN, "from-ci", "the environment wins (CI secrets)");
    for (const file of walk(r)) assert.ok(!SECRETISH.test(readFileSync(file, "utf8")), `secret written into the repo: ${file}`);
    const cfg = loadConfig(r);
    assert.deepEqual(Object.keys(cfg.notify.targets).sort(), ["jira", "slack"]); assert.equal(cfg.notify.targets.jira.project, "PLAT");
    const v = overview(r, { env, git: false });
    assert.equal(v.outputs.find((x) => x.target === "slack").ready, true); assert.equal(v.outputs.find((x) => x.target === "jira").plan, "Team");
    assert.match(overviewText(v), /exhumo flaky -- go test \.\/\.\.\./);
  } finally { rmSync(r, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
});

test("credentials refuse to live inside the repository", () => {
  const r = repo();
  try { assert.throws(() => saveCredentials({ X_TOKEN: "v" }, { env: { EXHUMO_HOME: join(r, ".exhumo-home") }, root: r }), /inside the repository/); }
  finally { rmSync(r, { recursive: true, force: true }); }
});

test("connect gitlab: job file, one include line, MR note + commit status config; --dry-run writes nothing", async () => {
  const r = repo({ gh: false, gl: true }); const home = tmp();
  try {
    const env = { EXHUMO_HOME: home };
    const d = await connect("gitlab", { root: r, o: { git: false, "dry-run": true }, env });
    assert.equal(d.dryRun, true); assert.ok(!existsSync(join(r, ".gitlab")) && !existsSync(join(r, ".exhumo")));
    const out = await connect("gitlab", { root: r, o: { git: false, "no-login": true }, env });
    assert.match(readFileSync(join(r, ".gitlab-ci.yml"), "utf8"), /^test:\n[\s\S]*\ninclude:\n {2}- local: \.gitlab\/exhumo\.gitlab-ci\.yml\n$/);
    assert.match(readFileSync(join(r, ".gitlab", "exhumo.gitlab-ci.yml"), "utf8"), /exhumo ingest go-test\.json --repro --send/);
    assert.equal(loadConfig(r).notify.targets.gitlab.commit_status, true);
    assert.ok(out.next.some((n) => /GITLAB_TOKEN \(masked\)/.test(n)));
  } finally { rmSync(r, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
});

test("config editing keeps the user's other lines and replaces only the connected block", () => {
  const t = setNotify(DEFAULT_CONFIG, "slack", { webhook_url_env: "TEAM_SLACK" }, { dry_run: "false" });
  const c = parseYaml(t);
  assert.equal(c.notify.slack.webhook_url_env, "TEAM_SLACK"); assert.equal(c.notify.jira.project, "PLAT"); assert.equal(c.notify.dry_run, false);
  assert.match(t, /^ {2}# teams:/m, "comments kept");
  assert.deepEqual(Object.keys(SETUPS).sort(), ["github", "github-actions", "gitlab", "gitlab-ci", "jira", "linear", "slack", "teams", "webhook"]);
});

// ------------------------------------------------------------------ plans
function licence(payload, privateKey) {
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `exl1.${p}.${sign(null, Buffer.from(`exl1.${p}`), privateKey).toString("base64url")}`;
}

test("plans: no licence is Free; a signed licence is checked offline; tampering and expiry fall back to Free", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keys = [publicKey.export({ type: "spki", format: "der" }).toString("base64")];
  const tok = licence({ plan: "team", org: "acme", exp: "2027-12-31T00:00:00Z" }, privateKey);
  assert.deepEqual(verifyLicense(tok, { keys }), { ok: true, plan: "team", org: "acme", exp: "2027-12-31T00:00:00Z", seats: null });
  assert.equal(verifyLicense(tok).ok, false, "a key not in the list signs nothing");
  const [h, p, s] = tok.split("."); const forged = `${h}.${Buffer.from(JSON.stringify({ plan: "business", org: "acme" })).toString("base64url")}.${s}`;
  assert.match(verifyLicense(forged, { keys }).error, /signature/);
  assert.equal(verifyLicense(licence({ plan: "team", org: "acme", exp: "2020-01-01T00:00:00Z" }, privateKey), { keys }).expired, true);
  assert.equal(currentPlan({ env: { EXHUMO_HOME: "/nonexistent" } }).id, "open", "open-source build: no licence, nothing gated");
  assert.equal(currentPlan({ env: { EXHUMO_HOME: "/nonexistent", EXHUMO_EDITION: "hosted" } }).id, "free", "the hosted plan model: no licence = Free");
  const open = currentPlan({ env: { EXHUMO_HOME: "/nonexistent" } });
  for (const k of Object.keys(FEATURES)) assert.ok(allows(open, k), `open build allows ${k}`);
  assert.equal(certifyGate({ env: { CI_PROJECT_VISIBILITY: "private" }, plan: open }).ok, true, "open build: certificates for private repositories too");
  assert.match(planText(open), /no licence check/);
  assert.equal(LICENSE_KEYS.length, 0, "the open-source build trusts no licence signing key");
  assert.equal(currentPlan({ env: { EXHUMO_LICENSE: tok } }).id, "open", "a licence signed by any key is not used (no key is trusted)");
  const t = currentPlan({ env: { EXHUMO_LICENSE: tok }, keys }); assert.equal(t.id, "team"); assert.equal(t.org, "acme");
  assert.equal(currentPlan({ env: { EXHUMO_LICENSE: forged }, keys }).problem.length > 0, true);
});

test("plans: gates are upsell moments, never errors; the engine is never gated", () => {
  const free = { ...PLANS.free };
  for (const o of ["github", "gitlab", "slack", "teams"]) assert.ok(allows(free, `notify.${o}`));
  for (const o of ["jira", "linear", "pagerduty", "webhook"]) assert.ok(!allows(free, `notify.${o}`) && allows(PLANS.team, `notify.${o}`));
  assert.ok(!allows(PLANS.team, "policy.org") && allows(PLANS.business, "policy.org"));
  for (const k of Object.keys(FEATURES)) { const u = upsell(k, free); assert.match(u.text, /\$\d+/); assert.match(u.text, /exhumo plan/); assert.ok(!/error|denied|forbidden/i.test(u.text)); }
  assert.ok(!Object.keys(FEATURES).some((k) => /hunt|replay|explain|verify|flaky|record|atlas\.lookup|mcp|ui/.test(k)));
  const ev = join(tmp(), "event.json"); writeFileSync(ev, JSON.stringify({ repository: { private: false } }));
  assert.equal(certifyGate({ env: { GITHUB_EVENT_PATH: ev }, plan: free }).ok, true, "public repos get certificates on Free");
  const priv = certifyGate({ env: { CI_PROJECT_VISIBILITY: "private" }, plan: free }); assert.equal(priv.ok, false); assert.match(priv.text, /saved locally/);
  assert.ok(!/Team can|is verified|\)\s*\(/.test(priv.text), "plain English, no verdict claim, no double parentheses");
  const scratch = tmp(); assert.equal(certifyGate({ env: {}, plan: free, root: scratch }).visibility, "local", "no git remote: local, not private");
  assert.equal(certifyGate({ env: {}, plan: free, root: scratch }).ok, true, "a local directory gets the badge and PR comment written");
  spawnSync("git", ["init", "-q"], { cwd: scratch }); spawnSync("git", ["remote", "add", "origin", "https://example.invalid/acme/svc.git"], { cwd: scratch });
  assert.match(certifyGate({ env: {}, plan: free, root: scratch }).hint, /repo\.visibility: public/);
  rmSync(scratch, { recursive: true, force: true });
  assert.equal(certifyGate({ env: { CI_PROJECT_VISIBILITY: "private" }, plan: PLANS.team }).ok, true);
  assert.match(planText(free), /Team \(\$99 per org per month\) adds:/);
  rmSync(dirname(ev), { recursive: true, force: true });
});

test("notify on Free: a Team output is built as a preview, marked gated, and the CLI never sends it", async () => {
  const { fromSentry } = await import("../../lib/integrations/in/trackers.mjs");
  const { lookup, planJob, proofOf } = await import("../../lib/integrations/job.mjs");
  const inc = fromSentry(readFileSync(join(HERE, "fixtures", "sentry", "event_alert-grpc6854.json"), "utf8"))[0];
  const lk = await lookup(inc); const job = await planJob(inc, lk);
  const r = { incident: inc, lookup: lk, job, result: { proof: proofOf(job, { reproduced: { seed: 138, hash: "860a2ea8aa97" } }) } };
  const cfg = { notify: { dry_run: false, on: ["fixed-and-proven"], targets: { slack: {}, jira: { project: "PLAT" } } } };
  const p = notifyPlan(r, cfg, { plan: PLANS.free });
  assert.equal(p.requests.find((x) => x.target === "slack").gated, undefined);
  assert.equal(p.requests.find((x) => x.target === "jira").gated.needs, "team");
  assert.ok(notifyPlan(r, cfg, { plan: PLANS.team }).requests.every((x) => !x.gated));
});

// ------------------------------------------------------------------ dashboard
function localHunt(root) {
  const d = join(root, ".exhumo", "flaky", "example.com_demo_registry"); mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "run.json"), JSON.stringify({ tool: "exhumo", created: new Date(Date.now() - 3600e3).toISOString(), initrd: join(root, ".exhumo", "flaky", "build", "r.test.cpio.gz"), args: ["-test.timeout", "120s"], clock: "exhumo-clock-1", params: { mode: "boot", chaos: 0.05, jump: 4, step: 0.02, jitter: 1, mem: 256 }, seeds: "1..4", label: "example.com/demo/registry" }));
  writeFileSync(join(d, "results.jsonl"), [1, 2, 3, 4].map((s) => JSON.stringify({ seed: s, status: s === 2 ? "FAIL" : "ok", hash: s === 2 ? "6514aa287864" : `0000000000${s}0`, tests: ["TestGetDialsOnce"], sig: s === 2 ? "--- FAIL: TestGetDialsOnce" : "" })).join("\n") + "\n");
}

test("dashboard model: local hunts count, funnel/weekly/time saved add up, history beyond the plan is an upsell", () => {
  const r = tmp();
  try {
    localHunt(r);
    const ws = new Workspace(r);
    const loc = localRecords(ws);
    assert.equal(loc.length, 1); assert.equal(loc[0].result.proof.status, "reproduced"); assert.equal(loc[0].result.proof.reproduced.hash, "6514aa287864");
    const m = dashboardModel([], { ws, days: 28, plan: PLANS.free });
    assert.equal(m.local, 1); assert.equal(m.funnel[0].n, 1); assert.equal(m.funnel[1].n, 1); assert.equal(m.cards.length, 1);
    assert.match(m.cards[0].html, /6514aa287864/); assert.match(m.cards[0].html, /a hunt on this machine/);
    const now = Date.parse("2026-12-02T16:00:00Z");
    const recs = sampleRecords({ days: 28 });
    const f = dashboardModel(recs, { now, days: 28, plan: PLANS.free });
    assert.equal(f.window.days, 14); assert.ok(f.plan.hidden.incidents > 0); assert.match(f.plan.hidden.text, /kept on this machine/); assert.match(f.plan.hidden.text, /Team/);
    const t = dashboardModel(recs, { now, days: 28, plan: PLANS.team });
    assert.equal(t.window.days, 28); assert.equal(t.plan.hidden, null);
    for (let i = 1; i < t.funnel.length; i++) assert.ok(t.funnel[i].n <= t.funnel[i - 1].n || t.funnel[i].key === "explained", "a funnel never grows");
    assert.equal(t.weekly.reduce((a, w) => a + w.found, 0) <= t.families.length, true);
    assert.ok(t.saved.estimate && t.saved.hours > 0); assert.deepEqual(t.saved.assumptions, { repro_hours: 3, rerun_minutes: 10 });
    const custom = dashboardModel(recs, { now, days: 28, plan: PLANS.team, config: { dashboard: { time_saved: { repro_hours: 1, rerun_minutes: 0 } } } });
    assert.equal(custom.saved.hours, custom.saved.reproducedFamilies);
  } finally { rmSync(r, { recursive: true, force: true }); }
});

test("dashboard: one bug in one test is one family and one flaky test; certify and verify-fix runs are not hunts; local runs save no hours", () => {
  const r = tmp();
  try {
    localHunt(r);
    const hunt = (dir, label) => { mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "run.json"), JSON.stringify({ tool: "exhumo", created: new Date(Date.now() - 1800e3).toISOString(), initrd: join(dir, "x.cpio.gz"), args: [], clock: "exhumo-clock-1", params: { mode: "boot", chaos: 0.05, jump: 4, step: 0.02, jitter: 1, mem: 256 }, seeds: "1..2", ...(label ? { label } : {}) }));
      writeFileSync(join(dir, "results.jsonl"), [1, 2].map((s) => JSON.stringify({ seed: s, status: "FAIL", match: true, hash: `00000000000${s}`, tests: ["TestGetDialsOnce"], sig: s === 1 ? "WARNING: DATA RACE" : "--- FAIL: TestGetDialsOnce" })).join("\n") + "\n"); };
    const E = join(r, ".exhumo");
    hunt(join(E, "flaky-race", "example.com_demo_registry"), "example.com/demo/registry");          // the same test under -race
    hunt(join(E, "cert-1", "buggy")); hunt(join(E, "cert-1", "fixed")); hunt(join(E, "cert-1", "selfcheck-buggy"));   // certify's own runs
    writeFileSync(join(E, "cert-1", "certificate.json"), JSON.stringify({ created: new Date().toISOString(), claim: { level: "passes", buggyFail: 1, buggyRuns: 30, fixedFail: 0, fixedRuns: 40 }, images: {} }));
    hunt(join(E, "verify-1", "buggy")); writeFileSync(join(E, "verify-1", "verify.json"), JSON.stringify({ verdict: "fixed", created: new Date().toISOString() }));
    hunt(join(E, "flaky", "example.com_demo_registry", "baseline-chaos0"));
    const ws = new Workspace(r); const ix = ws.scan();
    assert.equal(ix.hunts.length, 2, "the flaky hunt and the -race hunt; the certify, verify-fix and baseline runs are not hunts");
    assert.equal(ix.internal.length, 5); assert.equal(ix.certificates.length, 1);
    const m = dashboardModel([], { ws, days: 14, plan: PLANS.free });
    assert.equal(m.local, 1, "one bug, one record"); assert.equal(m.families.length, 1); assert.equal(m.kpis.flakyTests, 1); assert.equal(m.kpis.incidents, 1);
    assert.equal(m.saved.hours, 0, "no hours saved from local experiments"); assert.equal(m.saved.estimate, true);
  } finally { rmSync(r, { recursive: true, force: true }); }
});

test("result card HTML escapes everything and links https only", () => {
  const m = cardModel({ incident: { id: "inc-000000000000", source: { system: "log", kind: "log" }, title: "<img src=x onerror=alert(1)>", links: [{ label: "x", url: "javascript:alert(1)" }], timestamps: {} }, lookup: null, job: { kind: "triage", needs: [] }, result: { proof: { status: "pending" } } });
  const h = cardHtml(m);
  assert.ok(!h.includes("<img") && h.includes("&lt;img")); assert.ok(!/javascript:/.test(h)); assert.ok(!/ style=|<script/.test(h));
});

const get = (port, path, headers = {}) => new Promise((ok, ko) => { const q = request({ host: "127.0.0.1", port, path, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => ok({ status: res.statusCode, headers: res.headers, body: b })); }); q.on("error", ko); q.end(); });

test("exhumo ui serves the Dashboard: same token, same CSP, read-only, assets and the card stylesheet", async () => {
  const r = tmp(); localHunt(r);
  const ui = createUiServer({ root: r, env: { EXHUMO_HOME: "/nonexistent", EXHUMO_EDITION: "hosted" } }); const { port } = await ui.listen(0);
  try {
    assert.equal((await get(port, "/dashboard/")).status, 403);
    const login = await get(port, `/?t=${ui.token}&next=dashboard`); assert.equal(login.status, 302); assert.equal(login.headers.location, "/dashboard/");
    const H = { Cookie: `exhumo_ui=${ui.token}` };
    const page = await get(port, "/dashboard/", H); assert.equal(page.status, 200); assert.match(page.headers["content-security-policy"], /default-src 'none'/); assert.match(page.body, /card\.css/); assert.match(page.body, /href="\.\.\/">Runs/);
    const m = JSON.parse((await get(port, "/dashboard/api/dashboard", H)).body);
    assert.equal(m.schema, "exhumo.dashboard/1"); assert.equal(m.local, 1); assert.equal(m.plan.id, "free"); assert.equal(m.window.days, 14);
    for (const f of ["app.js", "app.css", "card.css", "fonts/literata.woff2", "exhumo-icon.svg"]) assert.equal((await get(port, `/dashboard/${f}`, H)).status, 200, f);
    assert.equal((await get(port, "/dashboard/../../package.json", H)).status, 404);
    assert.equal((await get(port, "/dashboard/%2e%2e/%2e%2e/package.json", H)).status, 404);
    const css = readFileSync(join(HERE, "..", "..", "assets", "ui", "card.css"), "utf8"); assert.ok(!/https?:\/\//.test(css.replace(/\/\*[\s\S]*?\*\//g, "")));
    assert.ok((await get(port, "/", H)).body.includes('href="/dashboard/"'));
  } finally { await ui.close(); rmSync(r, { recursive: true, force: true }); }
});
