// Contract tests: every output connector, end to end through notify's send(), against recorded vendor fixtures
// (fixtures/contract/*.json: the request contract and a response recorded from the vendor's documentation).
// No live call: globalThis.fetch throws for the whole file, and every send gets a fake fetch that checks the
// request against its contract and answers with the recorded response.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { fromSentry } from "../../lib/integrations/in/trackers.mjs";
import { fromGoTestJson, fromJUnit } from "../../lib/integrations/in/ci.mjs";
import { fromOtel } from "../../lib/integrations/in/signals.mjs";
import { lookup, planJob, proofOf } from "../../lib/integrations/job.mjs";
import { FORMATTERS, markdown } from "../../lib/integrations/out/format.mjs";
import { cardModel, ladderText } from "../../lib/integrations/out/card.mjs";
import { send } from "../../lib/integrations/notify.mjs";
import { deviceFlow } from "../../lib/integrations/credentials.mjs";
import { PLANS } from "../../lib/plan.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const fx = (p) => readFileSync(join(HERE, "fixtures", p), "utf8");
const C = (n) => JSON.parse(fx(`contract/${n}.json`));
const ENV = JSON.parse(fx("ci/env.json"));
export const tmpRoot = () => (existsSync("/dev/shm") ? "/dev/shm" : undefined);

// values for the ${ENV} placeholders: shaped like the real ones, never contacted
const SEND_ENV = { SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/T0000/B0000/recorded", TEAMS_WEBHOOK_URL: "https://prod-00.westeurope.logic.azure.com/workflows/recorded/triggers/manual/paths/invoke",
  JIRA_EMAIL: "bot@acme.test", JIRA_API_TOKEN: "jira-recorded", LINEAR_API_KEY: "linear-recorded", PAGERDUTY_API_TOKEN: "pd-recorded", GITHUB_TOKEN: "github-recorded", GITLAB_TOKEN: "gitlab-recorded",
  EXHUMO_WEBHOOK_SECRET: "whsec-recorded", EXHUMO_WEBHOOK_URL: "https://hooks.acme.test/exhumo" };

let realFetch;
before(() => { realFetch = globalThis.fetch; globalThis.fetch = async (u) => { throw new Error(`live call attempted: ${u}`); }; });
after(() => { globalThis.fetch = realFetch; });

/** fake vendor: checks the contract, returns the recorded response; records what it saw */
function vendor(name, check = () => {}) {
  const c = C(name); const seen = [];
  const fetchImpl = async (url, o) => {
    assert.match(url, new RegExp(c.url), `${name}: URL ${url}`);
    assert.equal(o.method, "POST");
    const body = JSON.parse(o.body);
    for (const k of c.required) assert.ok(body[k] !== undefined, `${name}: body.${k} required by the contract`);
    check(body, o.headers, url, o.body);
    seen.push({ url, headers: o.headers, body });
    const r = c.response;
    return { status: r.status, ok: r.status < 300, text: async () => (typeof r.body === "string" ? r.body : JSON.stringify(r.body)) };
  };
  return { fetchImpl, seen, contract: c };
}

async function reports() {
  const sentry = fromSentry(fx("sentry/event_alert-grpc6854.json"))[0];
  const lk = await lookup(sentry); const job = await planJob(sentry, lk);
  const known = { incident: sentry, lookup: lk, job, result: { status: "reproduced", proof: proofOf(job, { reproduced: { seed: 138, hash: "860a2ea8aa97", reps: 2, identical: true, command: job.command } }) }, proofUrl: "https://proof.acme.test/p/1" };
  const ghEnv = { ...ENV["github-actions"] };
  const ci = fromGoTestJson(fx("ci/go-test.json"), { env: ghEnv })[0];
  const lk2 = await lookup(ci); const job2 = await planJob(ci, lk2);
  const flaky = { incident: ci, lookup: lk2, job: job2, result: { status: "reproduced", proof: proofOf(job2, { reproduced: { seed: 7, hash: "6514aa287864", command: "exhumo replay x.cpio.gz --seed 7 --expect 6514aa287864" } }) }, prNumber: 12 };
  const gl = fromJUnit(fx("ci/gotestsum-junit.xml"), { env: { ...ENV["gitlab-ci"], CI_MERGE_REQUEST_IID: "7" } })[0];
  const lk3 = await lookup(gl); const job3 = await planJob(gl, lk3);
  const glr = { incident: gl, lookup: lk3, job: job3, result: { status: "reproduced", proof: proofOf(job3, { reproduced: { seed: 3, hash: "aaaabbbbcccc" } }) } };
  const ot = fromOtel(fx("otel/traces.json"))[0]; const lk4 = await lookup(ot); const job4 = await planJob(ot, lk4);
  const pending = { incident: ot, lookup: lk4, job: job4, result: { proof: proofOf(job4, null) } };
  return { known, flaky, glr, pending };
}

const all = (x) => [].concat(x);

test("contract: Slack incoming webhook, Block Kit limits, recorded 200 ok", async () => {
  const R = await reports();
  for (const r of [R.known, R.flaky, R.pending]) {
    const v = vendor("slack", (b, h) => {
      assert.equal(h["Content-Type"], "application/json");
      assert.ok(b.blocks.length <= 50 && b.text.length <= 40000);
      for (const x of b.blocks) { if (x.type === "header") assert.ok(x.text.text.length <= 150); if (x.type === "section" && x.text) assert.ok(x.text.text.length <= 3000); }
      assert.match(JSON.stringify(b), /● Found/);
    });
    const res = await send(FORMATTERS.slack(r, {}), { env: SEND_ENV, fetchImpl: v.fetchImpl });
    assert.equal(res.ok, true); assert.equal(res.body, "ok"); assert.equal(v.seen.length, 1);
  }
});

test("contract: Teams Workflows webhook with an Adaptive Card 1.4, recorded 202", async () => {
  const R = await reports();
  const v = vendor("teams", (b) => { const a = b.attachments[0]; assert.equal(a.contentType, "application/vnd.microsoft.card.adaptive"); assert.equal(a.content.version, "1.4"); assert.ok(a.content.body.every((x) => ["TextBlock", "FactSet"].includes(x.type))); });
  const res = await send(FORMATTERS.teams(R.known, {}), { env: SEND_ENV, fetchImpl: v.fetchImpl });
  assert.equal(res.status, 202);
});

test("contract: Jira create issue (ADF, Basic auth), recorded 201; the attachment waits for the issue key", async () => {
  const R = await reports();
  const v = vendor("jira", (b, h) => {
    assert.equal(h.Authorization, "Basic " + Buffer.from("bot@acme.test:jira-recorded").toString("base64"));
    assert.equal(b.fields.project.key, "PLAT"); assert.ok(b.fields.summary.length <= 255); assert.equal(b.fields.description.type, "doc"); assert.equal(b.fields.description.version, 1);
    assert.ok(b.fields.labels.every((l) => !/\s/.test(l)), "Jira labels cannot contain spaces");
  });
  const [create, attach] = FORMATTERS.jira({ ...R.known, bundle: "proof.tar.gz" }, { base_url: "https://acme.atlassian.net", project: "PLAT" });
  const res = await send(create, { env: SEND_ENV, fetchImpl: v.fetchImpl });
  assert.equal(res.status, 201); assert.equal(JSON.parse(res.body).key, "PLAT-24");
  assert.match((await send(attach, { env: SEND_ENV, fetchImpl: v.fetchImpl })).skipped, /attachments/);
});

test("contract: Linear GraphQL issueCreate, recorded response; attachmentCreate waits for the issue id", async () => {
  const R = await reports();
  const v = vendor("linear", (b, h) => { assert.equal(h.Authorization, "linear-recorded"); assert.match(b.query, /^mutation IssueCreate/); assert.match(b.variables.input.teamId, /^[0-9a-f-]{36}$/); assert.ok(b.variables.input.title.length <= 255); });
  const [c, a] = FORMATTERS.linear(R.known, { team_id: "9cfb482a-81e3-4154-b5b9-2c805e70a02d" });
  const res = await send(c, { env: SEND_ENV, fetchImpl: v.fetchImpl });
  assert.equal(JSON.parse(res.body).data.issueCreate.issue.identifier, "ENG-123");
  assert.match((await send(a, { env: SEND_ENV, fetchImpl: v.fetchImpl })).skipped, /previous response/);
});

test("contract: PagerDuty incident note, recorded response", async () => {
  const R = await reports();
  const v = vendor("pagerduty", (b, h) => { assert.equal(h.Authorization, "Token token=pd-recorded"); assert.match(h.From, /@/); assert.ok(b.note.content.length <= 2000); });
  const res = await send(FORMATTERS.pagerduty({ ...R.known, pagerdutyIncident: "Q2ABCDEF0GHIJK" }, { from: "oncall@acme.test" }), { env: SEND_ENV, fetchImpl: v.fetchImpl });
  assert.equal(res.status, 200);
});

test("contract: GitHub PR comment + check run on the CI commit; issue for a production crash, never a check run", async () => {
  const R = await reports();
  const reqs = all(FORMATTERS.github(R.flaky, { check_run: true }));
  assert.deepEqual(reqs.map((r) => r.target), ["github", "github-check"]);
  const vc = vendor("github-comment", (b, h) => { assert.equal(h.Authorization, "Bearer github-recorded"); assert.equal(h["X-GitHub-Api-Version"], "2022-11-28"); assert.ok(b.body.length <= 65536); assert.match(b.body, /<!-- exhumo:inc-/); assert.match(b.body, /● Found {2}● Reproduced/); });
  assert.equal((await send(reqs[0], { env: SEND_ENV, fetchImpl: vc.fetchImpl })).status, 201);
  const vk = vendor("github-check", (b) => { assert.equal(b.name, "Exhumo"); assert.equal(b.head_sha, ENV["github-actions"].GITHUB_SHA); assert.equal(b.status, "completed"); assert.ok(["neutral", "success"].includes(b.conclusion)); assert.ok(b.output.title.length <= 255 && b.output.summary.length <= 65535); });
  assert.equal((await send(reqs[1], { env: SEND_ENV, fetchImpl: vk.fetchImpl })).status, 201);
  const prod = all(FORMATTERS.github(R.known, { check_run: true }));
  assert.deepEqual(prod.map((r) => r.target), ["github"], "a Sentry crash is not a CI result: no check run");
  const vi = vendor("github-issue", (b) => assert.ok(b.title.length <= 256));
  assert.equal((await send(prod[0], { env: SEND_ENV, fetchImpl: vi.fetchImpl })).status, 201);
});

test("contract: GitLab MR note + commit status from a merge-request pipeline; issue otherwise", async () => {
  const R = await reports();
  const reqs = all(FORMATTERS.gitlab(R.glr, { commit_status: true }));
  assert.deepEqual(reqs.map((r) => r.target), ["gitlab", "gitlab-status"]);
  const vn = vendor("gitlab-note", (b, h) => { assert.equal(h["PRIVATE-TOKEN"], "gitlab-recorded"); assert.match(b.body, /Reproduced/); });
  assert.equal((await send(reqs[0], { env: SEND_ENV, fetchImpl: vn.fetchImpl })).status, 201);
  const vs = vendor("gitlab-status", (b) => { assert.ok(["pending", "running", "success", "failed", "canceled", "skipped"].includes(b.state)); assert.equal(b.name, "exhumo"); assert.ok(b.description.length <= 255); });
  assert.equal((await send(reqs[1], { env: SEND_ENV, fetchImpl: vs.fetchImpl })).status, 201);
  const vi = vendor("gitlab-issue", (b) => assert.equal(typeof b.labels, "string"));
  assert.equal((await send(all(FORMATTERS.gitlab(R.known, { project_id: "acme/edge" }))[0], { env: SEND_ENV, fetchImpl: vi.fetchImpl })).status, 201);
});

test("contract: generic webhook, HMAC-SHA256 of the exact body", async () => {
  const R = await reports();
  const v = vendor("webhook", (b, h, u, raw) => { assert.equal(b.schema, "exhumo.notification/1"); assert.equal(h["X-Exhumo-Signature"], "sha256=" + createHmac("sha256", "whsec-recorded").update(raw).digest("hex")); });
  const res = await send(FORMATTERS.webhook(R.known, { url: "https://hooks.acme.test/exhumo", secret_env: "EXHUMO_WEBHOOK_SECRET" }), { env: SEND_ENV, fetchImpl: v.fetchImpl });
  assert.equal(res.status, 204);
});

test("contract: a missing secret fails before any request; a plan-gated request is never sent", async () => {
  const R = await reports();
  await assert.rejects(send(FORMATTERS.slack(R.known, {}), { env: {}, fetchImpl: async () => assert.fail("no request") }), /SLACK_WEBHOOK_URL is not set/);
  const g = { ...FORMATTERS.jira(R.known, {})[0], gated: { needs: "team", text: "The Team plan ($99 per org per month) adds Jira issues" } };
  const res = await send(g, { env: SEND_ENV, fetchImpl: async () => assert.fail("no request") });
  assert.equal(res.gated, "team"); assert.match(res.skipped, /Team/);
});

test("result card: one model for every output (same headline, ladder and fingerprint)", async () => {
  const R = await reports();
  const m = cardModel(R.known);
  assert.equal(m.schema, "exhumo.card/1"); assert.equal(m.tone, "pass"); assert.equal(m.fingerprint, "860a2ea8aa97");
  assert.equal(ladderText(m), "● Found  ● Reproduced  ● Explained  ● Fixed with proof");
  assert.equal(ladderText(cardModel(R.pending)), "● Found  ○ Reproduced  ○ Explained  ○ Fixed with proof");
  const slack = JSON.stringify(FORMATTERS.slack(R.known, {}).body), md = markdown(R.known), teams = JSON.stringify(FORMATTERS.teams(R.known, {}).body);
  for (const s of [slack, md, teams]) { assert.ok(s.includes(m.headline), "same headline"); assert.ok(s.includes(ladderText(m)), "same ladder"); }
});

test("contract: GitHub device flow (recorded: pending, slow_down, token)", async () => {
  const c = C("device-github"); const polls = [...c.polls]; const sleeps = []; let shown = null;
  const fetchImpl = async (url, o) => {
    const p = new URLSearchParams(o.body);
    assert.equal(o.headers.Accept, "application/json"); assert.equal(p.get("client_id"), "Iv1.recorded");
    if (url === "https://github.com/login/device/code") { assert.equal(p.get("scope"), "repo"); return { ok: true, status: 200, json: async () => c.code.body }; }
    assert.equal(url, "https://github.com/login/oauth/access_token"); assert.equal(p.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code"); assert.equal(p.get("device_code"), c.code.body.device_code);
    return { ok: true, status: 200, json: async () => polls.shift() };
  };
  const r = await deviceFlow({ system: "github", clientId: "Iv1.recorded", fetchImpl, sleep: async (ms) => sleeps.push(ms), show: (x) => (shown = x) });
  assert.equal(r.token, "gho_RECORDEDEXAMPLEnotarealtoken000000000"); assert.equal(shown.user_code, "WDJB-MJHT");
  assert.deepEqual(sleeps, [5000, 5000, 10000], "interval, then +5 s after slow_down");
});

test("contract: GitLab device flow (recorded: pending, access_denied)", async () => {
  const c = C("device-gitlab"); const polls = [...c.polls];
  const fetchImpl = async (url) => (url.endsWith("/oauth/authorize_device") ? { ok: true, status: 200, json: async () => c.code.body } : { ok: true, status: 400, json: async () => polls.shift() });
  let shown = null;
  await assert.rejects(deviceFlow({ system: "gitlab", base: "https://gitlab.com", clientId: "app-recorded", fetchImpl, sleep: async () => {}, show: (x) => (shown = x) }), /declined/);
  assert.match(shown.verification_uri, /user_code=0A44L90H/);
});

test("input: a CI log by URL (a local server, not a vendor) is read like a file", async () => {
  const body = fx("ci/go-test.json");
  const srv = createServer((q, s) => { s.writeHead(200, { "Content-Type": "application/json" }); s.end(body); });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  const { ingestText } = await import("../../lib/integrations/in/index.mjs");
  try {
    const t = await (await realFetch(`http://127.0.0.1:${srv.address().port}/artifacts/go-test.json`)).text();
    const r = ingestText(t, { name: "go-test.json", env: ENV["github-actions"] });
    assert.equal(r.format, "go-test-json"); assert.equal(r.incidents.length, 1); assert.equal(r.incidents[0].repo.commit, ENV["github-actions"].GITHUB_SHA);
  } finally { srv.close(); }
});

test("plans: every output on Free or Team is one a contract above covers", () => {
  const covered = new Set(["slack", "teams", "jira", "linear", "pagerduty", "github", "gitlab", "webhook"]);
  for (const p of Object.values(PLANS)) for (const o of p.outputs) assert.ok(covered.has(o), o);
});
