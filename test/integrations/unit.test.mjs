// Unit tests: every normalizer, formatter, the config reader, signatures, the receiver and the dashboard server.
// Offline: the only sockets are 127.0.0.1 servers these tests start themselves.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createHmac } from "node:crypto";
import { request } from "node:http";
import { iso, validate, redact, incidentId, makeIncident, atlasText, SCHEMA } from "../../lib/integrations/incident.mjs";
import { parseXml } from "../../lib/integrations/xml.mjs";
import { parseYaml } from "../../lib/integrations/yaml.mjs";
import { ciContext, detectCi, fromJUnit, fromGoTestJson, parseJUnit, CI_SNIPPETS } from "../../lib/integrations/in/ci.mjs";
import { fromSentry, fromDatadog, fromNewRelic, verifySentry } from "../../lib/integrations/in/trackers.mjs";
import { fromOtel, fromPagerDuty, fromLog, verifyPagerDuty } from "../../lib/integrations/in/signals.mjs";
import { detect, ingestText } from "../../lib/integrations/in/index.mjs";
import { lookup, planJob, proofOf } from "../../lib/integrations/job.mjs";
import { slack, teams, jira, linear, pagerduty, github, gitlab, webhook, markdown, summarize, FORMATTERS } from "../../lib/integrations/out/format.mjs";
import { loadConfig, plan, send, DEFAULT_CONFIG } from "../../lib/integrations/notify.mjs";
import { connectText, SYSTEMS } from "../../lib/integrations/connect.mjs";
import { createHooksServer } from "../../lib/integrations/hooks-server.mjs";
import { createDashboardServer, ASSETS } from "../../lib/integrations/dashboard-server.mjs";
import { buildDashboard, familyKey } from "../../lib/integrations/dashboard-data.mjs";
import { sampleRecords } from "../../lib/integrations/sample.mjs";
import { Store } from "../../lib/integrations/store.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));   // fixtures/ lives here
const fx = (p) => readFileSync(join(HERE, "fixtures", p), "utf8");
const ENV = JSON.parse(fx("ci/env.json"));
const tmp = () => mkdtempSync(join(tmpdir(), "exhumo-int-"));

// ------------------------------------------------------------------ incident
test("iso() reads seconds, ms, ns, strings", () => {
  assert.equal(iso(1796203303.482), "2026-12-02T09:21:43.482Z");
  assert.equal(iso("1796203304000"), "2026-12-02T09:21:44.000Z");
  assert.equal(iso("1796203303482000000"), "2026-12-02T09:21:43.482Z");
  assert.equal(iso("2026-12-02T09:24:10Z"), "2026-12-02T09:24:10.000Z");
  assert.equal(iso(null), null); assert.equal(iso("not a date"), null);
});
test("incident ids are stable per source and validation lists problems", () => {
  assert.equal(incidentId("sentry", "1:2"), incidentId("sentry", "1:2"));
  assert.notEqual(incidentId("sentry", "1:2"), incidentId("datadog", "1:2"));
  const errs = validate({ schema: "x", id: "bad", source: { system: "nope", kind: "test-failure" }, timestamps: {}, evidence: [{ name: "e" }] });
  for (const w of ["schema", "id must", "source.system", "source.id", "title", "timestamps.occurred", "a test-failure needs test", "evidence e"]) assert.ok(errs.some((e) => e.includes(w)), w);
  assert.throws(() => makeIncident({ source: { system: "log", kind: "log", id: "x" } }), /title missing/);
});
test("redact() masks tokens and URL passwords", () => {
  const r = redact("Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345 url https://u:hunter2@h/x ghp_0123456789abcdefghijABCDEFGHIJ token=s3cr3t");
  for (const s of ["abcdefghijklmnop", "hunter2", "ghp_0123", "s3cr3t"]) assert.ok(!r.includes(s), s);
});

// ------------------------------------------------------------------ parsers
test("xml: entities, CDATA, nesting", () => {
  const r = parseXml(`<?xml version="1.0"?><a x="1 &amp; 2"><!-- c --><b>t&#x9;&lt;</b><b><![CDATA[<raw>]]></b><c/></a>`);
  const a = r.children[0];
  assert.equal(a.attrs.x, "1 & 2"); assert.equal(a.children[0].text, "t\t<"); assert.equal(a.children[1].text, "<raw>"); assert.equal(a.children.length, 3);
});
test("yaml: the default config and inline forms", () => {
  const c = parseYaml(DEFAULT_CONFIG);
  assert.equal(c.notify.dry_run, true); assert.deepEqual(c.notify.on, ["reproduced", "explained", "fixed-and-proven"]);
  assert.equal(c.notify.jira.project, "PLAT"); assert.deepEqual(c.notify.jira.labels, ["exhumo", "flaky"]); assert.equal(c.notify.teams, undefined);
  const y = parseYaml("a:\n  - x: 1\n    y: 'two # not a comment'\n  - z\nb: {k: v, n: 3}\nc: \"q\"  # comment\n");
  assert.deepEqual(y, { a: [{ x: 1, y: "two # not a comment" }, "z"], b: { k: "v", n: 3 }, c: "q" });
});

// ------------------------------------------------------------------ CI
test("CI context for each system", () => {
  const want = {
    "github-actions": ["acme/notifier", "1f0e2d3c", "feature/retry", "https://github.com/acme/notifier/actions/runs/9876543210"],
    "gitlab-ci": ["acme/ledger-sync", "7c1b9e0d", "main", "https://gitlab.example.com/acme/ledger-sync/-/jobs/48213"],
    jenkins: ["acme/edge-gateway", "0a1b2c3d", "main", "https://ci.example.com/job/edge-gateway/1532/"],
    circleci: ["acme/notifier", "2b3c4d5e", "main", "https://app.circleci.com/pipelines/github/acme/notifier/881/workflows/abc/jobs/2211"],
    buildkite: ["acme/payments-api", "3c4d5e6f", "main", "https://buildkite.com/acme/payments-api/builds/7310#018f2c4e-1a2b-4c3d-8e9f-0a1b2c3d4e5f"],
  };
  for (const [sys, [name, commit, branch, url]] of Object.entries(want)) {
    assert.equal(detectCi(ENV[sys]), sys);
    const c = ciContext(ENV[sys]);
    assert.equal(c.system, sys); assert.equal(c.repo.name, name, sys); assert.ok(c.repo.commit.startsWith(commit), sys); assert.equal(c.repo.branch, branch, sys); assert.equal(c.job.url, url, sys);
    assert.ok(CI_SNIPPETS[sys], sys);
  }
  assert.equal(ciContext(ENV.jenkins).repo.url, "https://git.example.com/acme/edge-gateway");
  assert.equal(detectCi({}), null);
});
test("JUnit (gotestsum): one incident per failed top-level test, with the Go panic as the stack", () => {
  const cases = parseJUnit(fx("ci/gotestsum-junit.xml"));
  assert.equal(cases.length, 4); assert.equal(cases.filter((c) => c.failed).length, 1);
  const [inc] = fromJUnit(fx("ci/gotestsum-junit.xml"), { env: ENV["gitlab-ci"] });
  assert.equal(inc.schema, SCHEMA); assert.equal(inc.source.system, "gitlab-ci"); assert.equal(inc.source.kind, "test-failure");
  assert.equal(inc.test.id, "git.example.com/acme/ledger-sync/internal/batch/TestFlushOnClose");
  assert.equal(inc.stack.message, "panic: send on closed channel");
  assert.equal(inc.stack.frames[0].fn, "git.example.com/acme/ledger-sync/internal/batch.(*Batcher).flush");
  assert.equal(inc.stack.frames[0].line, 142);
  assert.equal(inc.repo.commit, ENV["gitlab-ci"].CI_COMMIT_SHA);
  assert.equal(inc.evidence[0].kind, "junit"); assert.equal(inc.evidence[0].bytes, Buffer.byteLength(fx("ci/gotestsum-junit.xml")));
  assert.deepEqual(validate(inc), []);
});
test("JUnit (Jest, any runner) works without Go", () => {
  const [inc] = fromJUnit(fx("ci/jest-junit.xml"), { env: ENV.jenkins });
  assert.equal(inc.source.system, "jenkins"); assert.equal(inc.test.name, "cart checkout is idempotent"); assert.equal(inc.test.pkg, "cart"); assert.equal(inc.test.file, "src/cart.test.js");
  assert.ok(!inc.stack);
});
test("go test -json: a test that passed and failed in one run is tagged flaky", () => {
  const incs = fromGoTestJson(fx("ci/go-test.json"), { env: ENV.circleci });
  assert.equal(incs.length, 1);
  const [inc] = incs;
  assert.equal(inc.test.id, "git.example.com/acme/notifier/ws/TestHubBroadcast"); assert.equal(inc.test.runs, 3); assert.equal(inc.test.failures, 1);
  assert.match(inc.tags.flaky, /passed and failed/); assert.equal(inc.source.system, "circleci");
  assert.match(inc.evidence[1].excerpt, /got 9 messages, want 10/);
});

// ------------------------------------------------------------------ trackers
test("Sentry event_alert (Go): frames rebuilt as a Go panic, modules and commit kept", () => {
  const [inc] = fromSentry(fx("sentry/event_alert-grpc6854.json"), { resource: "event_alert" });
  assert.equal(inc.source.system, "sentry"); assert.equal(inc.severity, "critical");
  assert.equal(inc.stack.lang, "go"); assert.equal(inc.stack.message, "panic: send on closed channel");
  assert.match(inc.stack.raw, /^panic: send on closed channel\n\ngoroutine 1 \[running\]:\ngoogle\.golang\.org\/grpc\.\(\*Server\)\.serveStreams\.func2\(\.\.\.\)/);
  assert.equal(inc.repo.commit, "4f1c2d9e8b7a"); assert.equal(inc.service.name, "edge-gateway");
  assert.equal(inc.tags["module:google.golang.org/grpc"], "v1.60.0"); assert.equal(inc.timestamps.occurred, "2026-12-02T09:21:43.482Z");
});
test("Sentry docs example (JavaScript) and issue webhook", () => {
  const [js] = fromSentry(fx("sentry/event_alert-docs-js.json"));
  assert.equal(js.stack.lang, "node"); assert.equal(js.stack.message, "ReferenceError: heck is not defined"); assert.equal(js.timestamps.occurred, "2019-08-19T21:06:17.677Z");
  const [is] = fromSentry(fx("sentry/issue-created.json"), { resource: "issue" });
  assert.equal(is.count, 1); assert.match(is.stack.message, /send on closed channel/); assert.match(is.tags.note, /event:read/);
  assert.deepEqual(fromSentry({ action: "resolved", data: { issue: { id: "1" } }, installation: {} }, { resource: "issue" }), []);
});
test("Sentry signature: HMAC-SHA256 hex of the raw body with the client secret", () => {
  const body = fx("sentry/event_alert-grpc6854.json"); const sig = createHmac("sha256", "s").update(body).digest("hex");
  assert.equal(verifySentry("s", body, { "sentry-hook-signature": sig }), true);
  assert.equal(verifySentry("s", body + " ", { "sentry-hook-signature": sig }), false);
  assert.equal(verifySentry("", body, { "sentry-hook-signature": sig }), false);
});
test("Datadog template payload: stack out of the %%% markdown, tags parsed, recoveries ignored", () => {
  const [inc] = fromDatadog(fx("datadog/webhook-error-tracking.json"));
  assert.equal(inc.title, "New error in edge-gateway: panic: send on closed channel");
  assert.equal(inc.stack.lang, "go"); assert.equal(inc.stack.frames.length, 5); assert.equal(inc.repo.commit, "4f1c2d9e8b7a"); assert.equal(inc.service.environment, "production");
  assert.deepEqual(fromDatadog({ ...JSON.parse(fx("datadog/webhook-error-tracking.json")), alert_transition: "Recovered" }), []);
});
test("New Relic workflow payload", () => {
  const [inc] = fromNewRelic(fx("newrelic/workflow-webhook.json"));
  assert.equal(inc.severity, "critical"); assert.equal(inc.service.name, "notifier"); assert.equal(inc.repo.commit, "5e6f70819a2b");
  assert.match(inc.stack.message, /nil pointer dereference/); assert.equal(inc.stack.frames[0].fn, "git.example.com/acme/notifier/retry.(*Backoff).Next");
  assert.deepEqual(fromNewRelic({ ...JSON.parse(fx("newrelic/workflow-webhook.json")), state: "CLOSED" }), []);
});

// ------------------------------------------------------------------ tracing, alerting, logs
test("OTLP/JSON: one incident per failing trace, exception event as the stack", () => {
  const incs = fromOtel(fx("otel/traces.json"));
  assert.equal(incs.length, 1);
  const [inc] = incs;
  assert.equal(inc.source.kind, "trace"); assert.equal(inc.tags.traceId, "3e6b4e33959b050320c54d9252263517"); assert.equal(inc.tags.errorSpans, "3");
  assert.equal(inc.service.name, "orders"); assert.match(inc.stack.message, /duplicate reservation/); assert.equal(inc.repo.commit, "3c4d5e6f708192a3");
  assert.equal(inc.tags.workloadRoots, "2");
});
test("PagerDuty v3: incident.triggered becomes an alert; signature v1= with rotation", () => {
  const body = fx("pagerduty/incident-triggered.json");
  const [inc] = fromPagerDuty(body);
  assert.equal(inc.source.kind, "alert"); assert.equal(inc.tags["pagerduty.incident"], "Q2ABCDEF0GHIJK"); assert.equal(inc.service.name, "edge-gateway"); assert.equal(inc.severity, "critical");
  assert.deepEqual(fromPagerDuty({ event: { event_type: "incident.resolved", data: {} } }), []);
  const v1 = (k) => "v1=" + createHmac("sha256", k).update(body).digest("hex");
  assert.equal(verifyPagerDuty("new", body, { "x-pagerduty-signature": `${v1("old")},${v1("new")}` }), true);
  assert.equal(verifyPagerDuty("new", body, { "x-pagerduty-signature": v1("old") }), false);
});
test("logs: each distinct crash once (Go panic with its goroutine dump, Python traceback)", () => {
  const incs = fromLog(fx("logs/k8s-crash.log"), { name: "k8s-crash.log" });
  assert.equal(incs.length, 2);
  assert.equal(incs[0].stack.message, "panic: send on closed channel"); assert.equal(incs[0].stack.frames.length, 5); assert.ok(!incs[0].stack.raw.includes("container restarted"));
  assert.equal(incs[0].timestamps.occurred, "2026-12-02T09:21:43.482Z");   // the panic line's own timestamp
  assert.equal(incs[1].stack.lang, "python"); assert.equal(incs[1].stack.message, "KeyError: 'o-03-00'");
  assert.equal(fromLog(fx("logs/k8s-crash.log") + "\n" + fx("logs/k8s-crash.log")).length, 2);
});
test("detect() recognises every fixture", () => {
  const want = { "ci/gotestsum-junit.xml": "junit", "ci/jest-junit.xml": "junit", "ci/go-test.json": "go-test-json", "sentry/event_alert-grpc6854.json": "sentry", "sentry/issue-created.json": "sentry",
    "datadog/webhook-error-tracking.json": "datadog", "newrelic/workflow-webhook.json": "newrelic", "otel/traces.json": "otel", "pagerduty/incident-triggered.json": "pagerduty", "logs/k8s-crash.log": "log" };
  for (const [f, k] of Object.entries(want)) assert.equal(detect(fx(f)), k, f);
  assert.equal(detect("{}", { "sentry-hook-resource": "issue" }), "sentry");
  assert.throws(() => ingestText("x", { format: "nope" }), /unknown format/);
});

// ------------------------------------------------------------------ atlas + jobs
test("atlas: the grpc-go #6854 panic is a known family from Sentry frames, Datadog text and a raw log", async () => {
  for (const inc of [fromSentry(fx("sentry/event_alert-grpc6854.json"))[0], fromDatadog(fx("datadog/webhook-error-tracking.json"))[0], fromLog(fx("logs/k8s-crash.log"))[0]]) {
    const lk = await lookup(inc);
    assert.equal(lk.verdict, "known family", inc.source.system); assert.equal(lk.family.id, "grpc-go#6854"); assert.ok(lk.family.score >= 0.9, String(lk.family.score));
  }
  const lk2 = await lookup(fromJUnit(fx("ci/gotestsum-junit.xml"), { env: ENV["gitlab-ci"] })[0]);
  assert.notEqual(lk2.verdict, "known family");   // same panic message, different code: not grpc
});
test("jobs: replay for known families, flaky hunt for tests, trace hunt, postmortem, triage", async () => {
  const k = async (inc) => (await planJob(inc, await lookup(inc))).kind;
  const s = fromSentry(fx("sentry/event_alert-grpc6854.json"))[0];
  const j = await planJob(s, await lookup(s));
  assert.equal(j.kind, "replay-known"); assert.deepEqual(j.argv.slice(0, 3), ["gallery", "replay", "grpc-go-6854"]); assert.equal(j.command, "exhumo gallery replay grpc-go-6854 --reps 2");
  const t = fromJUnit(fx("ci/gotestsum-junit.xml"), { env: ENV["gitlab-ci"] })[0];
  const jt = await planJob(t, await lookup(t));
  assert.equal(jt.kind, "flaky-hunt"); assert.equal(jt.command, "exhumo flaky --seeds 1..24 -- go test -run ^TestFlushOnClose$ ./internal/batch");
  assert.equal(await k(fromOtel(fx("otel/traces.json"))[0]), "trace-hunt");
  assert.equal(await k(fromPagerDuty(fx("pagerduty/incident-triggered.json"))[0]), "postmortem");
  assert.equal(await k(fromLog(fx("logs/k8s-crash.log"))[1]), "triage");
});
test("proof ladder: replayed known family with a verified upstream fix is fixed-and-proven", async () => {
  const s = fromSentry(fx("sentry/event_alert-grpc6854.json"))[0]; const j = await planJob(s, await lookup(s));
  assert.equal(proofOf(j, null).status, "pending");
  const p = proofOf(j, { reproduced: { seed: 138, hash: "860a2ea8aa97" } });
  assert.equal(p.status, "fixed-and-proven"); assert.equal(p.fixed.version, "v1.60.1"); assert.equal(p.fixed.seeds, 101);
  assert.equal(proofOf({ lookup: {} }, { reproduced: {}, explained: { file: "a.go", line: 1 } }).status, "explained");
});

// ------------------------------------------------------------------ formatters
async function grpcReport() {
  const inc = fromSentry(fx("sentry/event_alert-grpc6854.json"))[0]; const lk = await lookup(inc); const job = await planJob(inc, lk);
  const result = { status: "reproduced", proof: proofOf(job, { reproduced: { seed: 138, hash: "860a2ea8aa97", reps: 2, identical: true, command: job.command, signature: "panic: send on closed channel" } }) };
  return { incident: inc, lookup: lk, job, result, proofUrl: "https://proof.example.com/p/abc" };
}
const noSecretsNoAttribution = (x) => { const s = JSON.stringify(x); assert.ok(!/(sk-|xox[bp]-|ghp_|glpat-|lin_api_)/.test(s), "secret-looking token"); assert.ok(!/powered by|generated by/i.test(s), "third-party attribution"); };
test("Slack Block Kit within documented limits", async () => {
  const m = slack(await grpcReport());
  assert.equal(m.url, "${SLACK_WEBHOOK_URL}");
  const b = m.body.blocks;
  assert.ok(b.length <= 50); assert.equal(b[0].type, "header"); assert.ok(b[0].text.text.length <= 150); assert.equal(b[0].text.type, "plain_text");
  for (const x of b) {
    if (x.type === "section") { if (x.text) assert.ok(x.text.text.length >= 1 && x.text.text.length <= 3000); if (x.fields) { assert.ok(x.fields.length <= 10); for (const f of x.fields) assert.ok(f.text.length <= 2000); } }
    if (x.type === "context") assert.ok(x.elements.length <= 10);
    if (x.type === "actions") for (const e of x.elements) { assert.equal(e.type, "button"); assert.ok(e.text.text.length <= 75); assert.match(e.url, /^https:\/\//); assert.ok(e.action_id.length <= 255); }
  }
  assert.match(JSON.stringify(b), /exhumo gallery replay grpc-go-6854/);
  assert.match(m.body.text, /fixed in grpc v1\.60\.1/);
  noSecretsNoAttribution(m);
});
test("Teams Adaptive Card 1.4", async () => {
  const m = teams(await grpcReport());
  const a = m.body.attachments[0];
  assert.equal(m.body.type, "message"); assert.equal(a.contentType, "application/vnd.microsoft.card.adaptive"); assert.equal(a.content.type, "AdaptiveCard"); assert.equal(a.content.version, "1.4");
  assert.ok(a.content.body.some((x) => x.type === "FactSet")); assert.ok(a.content.actions.every((x) => x.type === "Action.OpenUrl"));
});
test("Jira REST v3 create issue with an ADF description", async () => {
  const [m] = jira(await grpcReport(), { base_url: "https://example.atlassian.net/", project: "EDGE", issue_type: "Bug", labels: ["exhumo", "prod crash"] });
  assert.equal(m.url, "https://example.atlassian.net/rest/api/3/issue"); assert.match(m.headers.Authorization, /^Basic \$\{base64\(JIRA_EMAIL:JIRA_API_TOKEN\)\}$/);
  const f = m.body.fields;
  assert.equal(f.project.key, "EDGE"); assert.equal(f.issuetype.name, "Bug"); assert.ok(f.summary.length <= 255); assert.deepEqual(f.labels, ["exhumo", "prod-crash", "exhumo-fixed-and-proven"]);
  assert.equal(f.description.type, "doc"); assert.equal(f.description.version, 1);
  const types = new Set(); const walk = (n) => { types.add(n.type); (n.content || []).forEach(walk); }; walk(f.description);
  for (const t of types) assert.ok(["doc", "paragraph", "text", "table", "tableRow", "tableHeader", "tableCell", "codeBlock", "expand", "bulletList", "listItem"].includes(t), t);
  const withBundle = jira({ ...(await grpcReport()), bundle: "proof.tar.gz" });
  assert.equal(withBundle[1].headers["X-Atlassian-Token"], "no-check");
});
test("Linear GraphQL issueCreate + attachmentCreate", async () => {
  const [c, a] = linear(await grpcReport(), { team_id: "9cfb482a-81e3-4154-b5b9-2c805e70a02d" });
  assert.equal(c.url, "https://api.linear.app/graphql"); assert.equal(c.headers.Authorization, "${LINEAR_API_KEY}");
  assert.match(c.body.query, /issueCreate\(input: \$input\)/); assert.equal(c.body.variables.input.teamId, "9cfb482a-81e3-4154-b5b9-2c805e70a02d");
  assert.match(c.body.variables.input.description, /exhumo gallery replay/);
  assert.match(a.body.query, /attachmentCreate/); assert.equal(a.body.variables.input.url, "https://proof.example.com/p/abc");
});
test("PagerDuty note, GitHub and GitLab comments, generic webhook", async () => {
  const r = await grpcReport();
  const pd = pagerduty({ ...r, pagerdutyIncident: "Q2ABCDEF0GHIJK" }, { from: "a@example.com" });
  assert.equal(pd.url, "https://api.pagerduty.com/incidents/Q2ABCDEF0GHIJK/notes"); assert.equal(pd.headers.From, "a@example.com"); assert.ok(pd.body.note.content.length <= 2000);
  const gh = github(r, { repo: "example-org/edge-gateway", number: 12 });
  assert.equal(gh.url, "https://api.github.com/repos/example-org/edge-gateway/issues/12/comments"); assert.match(gh.body.body, /<!-- exhumo:inc-[0-9a-f]{12} -->/);
  assert.equal(github(r, {}).url, "https://api.github.com/repos/example-org/edge-gateway/issues");
  const gl = gitlab(r, { project_id: "acme/edge", mr_iid: 7 });
  assert.equal(gl.url, "https://gitlab.com/api/v4/projects/acme%2Fedge/merge_requests/7/notes"); assert.equal(gl.headers["PRIVATE-TOKEN"], "${GITLAB_TOKEN}");
  assert.equal(gitlab(r, { project_id: "acme/edge" }).url, "https://gitlab.com/api/v4/projects/acme%2Fedge/issues");
  const wh = webhook(r, { url: "https://hooks.example.com/x", secret_env: "S" });
  assert.equal(wh.body.schema, "exhumo.notification/1"); assert.equal(wh.body.status, "fixed-and-proven"); assert.match(wh.headers["X-Exhumo-Signature"], /hmac\(S, body\)/);
  const md = markdown(r);
  assert.match(md, /Reproduced by Exhumo/); assert.match(md, /```sh\nexhumo gallery replay grpc-go-6854 --reps 2\n```/);
  for (const f of Object.values(FORMATTERS)) noSecretsNoAttribution(f(r, {}));
});
test("summaries for a not-yet-reproduced incident say what is needed", async () => {
  const inc = fromOtel(fx("otel/traces.json"))[0]; const lk = await lookup(inc); const job = await planJob(inc, lk);
  const s = summarize({ incident: inc, lookup: lk, job, result: { proof: proofOf(job, null) } });
  assert.equal(s.status, "pending"); assert.match(s.headline, /not reproduced yet/i); assert.match(s.next, /Needs: a guest image/);
});

// ------------------------------------------------------------------ notify
test("notify: dry run by default, status filter, env-filled send with a stub fetch", async () => {
  const d = tmp();
  try {
    const cfg = loadConfig(d);
    // no config file: nothing is targeted (0.3 planned Slack and Jira against placeholders); the plan says what to run
    assert.equal(cfg.file, null); assert.equal(cfg.notify.dry_run, true); assert.deepEqual(Object.keys(cfg.notify.targets), []);
    const r = await grpcReport();
    assert.deepEqual(plan(r, cfg).requests, []); assert.match(plan(r, cfg).hint, /exhumo connect slack/);
    const both = { notify: { ...cfg.notify, targets: { slack: {}, jira: {} } } };
    assert.deepEqual(plan(r, both).requests.map((x) => x.target), ["slack", "jira"]);
    assert.match(plan({ ...r, result: { proof: { status: "pending" } } }, cfg).skipped, /not in notify.on/);
    const req = slack(r);
    await assert.rejects(send(req, { env: {}, fetchImpl: async () => { throw new Error("must not be called"); } }), /SLACK_WEBHOOK_URL is not set/);
    let seen = null;
    const res = await send(req, { env: { SLACK_WEBHOOK_URL: "https://hooks.slack.test/T/B/X" }, fetchImpl: async (u, o) => { seen = { u, o }; return { status: 200, ok: true, text: async () => "ok" }; } });
    assert.equal(res.ok, true); assert.equal(seen.u, "https://hooks.slack.test/T/B/X"); assert.equal(JSON.parse(seen.o.body).blocks.length, req.body.blocks.length);
    const jr = jira(r)[0]; let auth = null;
    await send(jr, { env: { JIRA_EMAIL: "a@b.c", JIRA_API_TOKEN: "t" }, fetchImpl: async (u, o) => { auth = o.headers.Authorization; return { status: 201, ok: true, text: async () => "{}" }; } });
    assert.equal(auth, "Basic " + Buffer.from("a@b.c:t").toString("base64"));
    mkdirSync(join(d, ".exhumo")); writeFileSync(join(d, ".exhumo", "config.yml"), "notify:\n  dry_run: false\n  on: [pending]\n  webhook: {url: https://h.example.com/x}\n");
    const c2 = loadConfig(d); assert.equal(c2.notify.dry_run, false); assert.deepEqual(Object.keys(c2.notify.targets), ["webhook"]);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

// ------------------------------------------------------------------ connect
test("connect: every system prints 1 to 3 numbered steps", () => {
  for (const s of Object.keys(SYSTEMS)) {
    const t = connectText(s, { base: "https://r.example.com" });
    const n = (t.match(/^\d\. /gm) || []).length;
    assert.ok(n >= 1 && n <= 3, `${s}: ${n} steps`);
  }
  assert.match(connectText("sentry", { base: "https://r.example.com" }), /https:\/\/r\.example\.com\/hooks\/sentry/);
  assert.match(connectText("nope"), /Inputs: .*sentry/);
});

// ------------------------------------------------------------------ receiver
const http = (port, path, { method = "GET", headers = {}, body } = {}) => new Promise((ok, ko) => {
  const r = request({ host: "127.0.0.1", port, path, method, headers }, (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => ok({ status: res.statusCode, headers: res.headers, body: b })); });
  r.on("error", ko); if (body) r.write(body); r.end();
});
test("hooks receiver: signatures and tokens are required; accepted deliveries land in the store", async () => {
  const d = tmp(); const env = { SENTRY_CLIENT_SECRET: "sec", EXHUMO_HOOK_TOKEN: "tok" };
  let resolveDone; const done = new Promise((r) => (resolveDone = r));
  const h = createHooksServer({ root: d, env, repro: false, onDone: () => resolveDone() });
  const port = await h.listen(0);
  try {
    const body = fx("sentry/event_alert-grpc6854.json");
    assert.equal((await http(port, "/hooks/sentry", { method: "POST", body, headers: { "sentry-hook-resource": "event_alert" } })).status, 401);
    assert.equal((await http(port, "/hooks/datadog", { method: "POST", body: fx("datadog/webhook-error-tracking.json"), headers: { "x-exhumo-token": "nope" } })).status, 401);
    assert.equal((await http(port, "/hooks/unknown", { method: "POST", body: "{}" })).status, 404);
    assert.equal((await http(port, "/hooks/sentry")).status, 405);
    const ok = await http(port, "/hooks/sentry", { method: "POST", body, headers: { "sentry-hook-resource": "event_alert", "sentry-hook-signature": createHmac("sha256", "sec").update(body).digest("hex") } });
    assert.equal(ok.status, 202);
    const id = JSON.parse(ok.body).accepted[0];
    await done;
    const rec = new Store(d).get(id);
    assert.equal(rec.lookup.family.id, "grpc-go#6854"); assert.equal(rec.job.kind, "replay-known"); assert.equal(rec.result.status, "planned");
  } finally { await h.close(); rmSync(d, { recursive: true, force: true }); }
});

// ------------------------------------------------------------------ dashboard
test("dashboard model over sample data: consistent KPIs, non-negative times, labelled as sample", () => {
  const now = Date.parse("2026-12-02T16:00:00Z");
  const d = buildDashboard(sampleRecords({ now }), { now, sample: true, quota: 5000 });
  assert.equal(d.sample, true); assert.equal(d.flaky.days.length, 28);
  assert.ok(d.kpis.incidents > 50); assert.ok(d.kpis.reproduced <= d.kpis.incidents); assert.equal(d.kpis.families, d.families.length);
  assert.equal(d.kpis.fixedProven + d.kpis.openFamilies, d.kpis.families);
  for (const f of d.families) { assert.ok(f.mttrHours == null || f.mttrHours >= 0, f.id); assert.ok(["pending", "reproduced", "explained", "fixed-and-proven"].includes(f.status)); }
  assert.ok(d.families.some((f) => f.id === "grpc-go#6854" && f.status === "fixed-and-proven"));
  assert.ok(d.rootFiles.length > 0); assert.ok(d.feed.length > 0 && d.feed.length <= 40);
  const sum = d.flaky.repos.reduce((a, r) => a + r.daily.reduce((x, y) => x + y, 0), 0);
  assert.equal(sum, d.flaky.repos.reduce((a, r) => a + r.tests.reduce((x, t) => x + t.total, 0), 0));
  assert.equal(familyKey({ incident: { title: "t" }, lookup: { query: { msgClass: "panic: x", frames: ["a.b"] } } }).known, false);
});
test("dashboard server: 127.0.0.1, token, host check, read-only, CSP, no traversal", async () => {
  const d = tmp();
  const s = createDashboardServer({ root: d, token: "t".repeat(24), sample: true });
  const { port } = await s.listen(0);
  const H = { host: `127.0.0.1:${port}` };
  try {
    assert.equal((await http(port, "/", { headers: H })).status, 403);
    assert.equal((await http(port, "/", { headers: { host: `evil.example:${port}` } })).status, 421);
    const login = await http(port, `/?t=${"t".repeat(24)}`, { headers: H });
    assert.equal(login.status, 302); assert.match(login.headers["set-cookie"][0], /HttpOnly; SameSite=Strict/);
    const C = { ...H, cookie: `exhumo_dash=${"t".repeat(24)}` };
    const page = await http(port, "/", { headers: C });
    assert.equal(page.status, 200); assert.match(page.headers["content-security-policy"], /default-src 'none'; script-src 'self'; style-src 'self';/);
    const api = JSON.parse((await http(port, "/api/dashboard", { headers: C })).body);
    assert.equal(api.schema, "exhumo.dashboard/1"); assert.equal(api.sample, true);
    assert.equal((await http(port, "/api/dashboard", { method: "POST", headers: C })).status, 405);
    assert.equal((await http(port, "/../package.json", { headers: C })).status, 404);
    assert.equal((await http(port, "/%2e%2e/lib/store.mjs", { headers: C })).status, 404);
    assert.equal((await http(port, "/fonts/literata.woff2", { headers: C })).status, 200);
    assert.equal((await http(port, "/api/incident?id=../../x", { headers: C })).status, 400);
  } finally { await s.close(); rmSync(d, { recursive: true, force: true }); }
});
test("dashboard assets make no external request and set no inline style or script", () => {
  const html = readFileSync(join(ASSETS, "index.html"), "utf8"); const js = readFileSync(join(ASSETS, "app.js"), "utf8"); const css = readFileSync(join(ASSETS, "app.css"), "utf8");
  for (const s of [html, js, css]) assert.ok(!/https?:\/\/(?!www\.w3\.org)/.test(s.replace(/\/\/ .*$/gm, "")), "external URL");
  assert.ok(!/<script>/.test(html) && !/ style="/.test(html + js) && !/ on\w+=/.test(html));
});
