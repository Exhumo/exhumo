// End-to-end demo, offline: a Sentry-style webhook for the grpc-go #6854 panic arrives at the local receiver
// (signed like Sentry signs it) -> Incident -> Crash Atlas lookup (known family) -> replay job (the real engine,
// gallery image, seed 138, twice) -> proof status -> Slack + Jira dry-run requests -> dashboard entry. Then the
// PagerDuty incident that paged on-call for the same outage arrives and gets a postmortem job + note (dry run).
// Writes everything under work/demo/ (wiped first). Nothing leaves the machine.
import { readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHmac } from "node:crypto";
import { createHooksServer } from "../../lib/integrations/hooks-server.mjs";
import { Store } from "../../lib/integrations/store.mjs";
import { loadConfig, plan } from "../../lib/integrations/notify.mjs";
import { buildDashboard } from "../../lib/integrations/dashboard-data.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "work", "demo");
const say = (s) => process.stdout.write(s + "\n");
rmSync(ROOT, { recursive: true, force: true });
mkdirSync(join(ROOT, ".exhumo"), { recursive: true });
mkdirSync(join(ROOT, "out"), { recursive: true });
writeFileSync(join(ROOT, ".exhumo", "config.yml"), `notify:
  dry_run: true
  on: [reproduced, explained, fixed-and-proven]
  slack:
    webhook_url_env: SLACK_WEBHOOK_URL
  jira:
    base_url: https://example.atlassian.net
    project: EDGE
    issue_type: Bug
    email_env: JIRA_EMAIL
    token_env: JIRA_API_TOKEN
    labels: [exhumo, production-crash]
  pagerduty:
    token_env: PAGERDUTY_API_TOKEN
    from: oncall@example.com
`);

// test-only secrets, generated here and never stored
const env = { SENTRY_CLIENT_SECRET: "demo-sentry-secret-" + process.pid, PAGERDUTY_WEBHOOK_SECRET: "demo-pd-secret-" + process.pid };
const done = [];
let wake = null;
const hooks = createHooksServer({ root: ROOT, env, repro: true, log: (s) => say(`  [hooks] ${s}`), onDone: (out, err) => { done.push(err || out); wake?.(); } });
const port = await hooks.listen(0);
// the fixtures carry fixed times; the demo moves them to "just now" so time-to-proof reads as it would live
const NOW = Date.now();
const shift = (file, body) => file.startsWith("sentry/") ? body.replace(/"timestamp": [\d.]+/, `"timestamp": ${(NOW - 150e3) / 1000}`).replace(/"datetime": "[^"]+"/, `"datetime": "${new Date(NOW - 150e3).toISOString()}"`)
  : body.replace(/"(occurred_at|created_at)": "[^"]+"/g, (_, k) => `"${k}": "${new Date(NOW - 30e3).toISOString()}"`);
const post = async (system, file, headers) => {
  const body = shift(file, readFileSync(join(HERE, "fixtures", file), "utf8"));
  const res = await fetch(`http://127.0.0.1:${port}/hooks/${system}`, { method: "POST", body, headers: { "Content-Type": "application/json", ...headers(body) } });
  return { status: res.status, json: await res.json() };
};
const waitOne = () => new Promise((ok) => { wake = ok; });

say("1. Sentry delivers an event_alert webhook (grpc-go v1.60.0 panic in production)");
const bad = await post("sentry", "sentry/event_alert-grpc6854.json", () => ({ "Sentry-Hook-Resource": "event_alert", "Sentry-Hook-Signature": "0".repeat(64) }));
say(`   unsigned/forged delivery -> HTTP ${bad.status} (${bad.json.error})`);
const t0 = Date.now();
let w = waitOne();
const ok = await post("sentry", "sentry/event_alert-grpc6854.json", (b) => ({ "Sentry-Hook-Resource": "event_alert", "Sentry-Hook-Timestamp": String(Math.floor(Date.now() / 1000)), "Sentry-Hook-Signature": createHmac("sha256", env.SENTRY_CLIENT_SECRET).update(b).digest("hex") }));
say(`   signed delivery -> HTTP ${ok.status}, accepted ${ok.json.accepted}`);
await w;
const r1 = done.at(-1);
if (r1 instanceof Error) throw r1;
const rep = r1[0].report;
say(`2. Atlas: ${rep.lookup.verdict} ${rep.lookup.family?.id} (score ${rep.lookup.family?.score}, ${rep.lookup.ms} ms)`);
say(`3. Job ${rep.job.kind}: ${rep.job.command}`);
say(`   result: ${rep.result.status} in ${rep.result.seconds} s; proof ${rep.result.proof.status}; seed ${rep.result.proof.reproduced?.seed} hash ${rep.result.proof.reproduced?.hash} (expected ${rep.result.proof.reproduced?.expected}), identical x${rep.result.proof.reproduced?.reps}`);
say(`   fix: ${rep.result.proof.fixed?.note || "none"}`);
say(`   webhook to proof: ${((Date.now() - t0) / 1000).toFixed(1)} s`);

say("4. PagerDuty pages on-call for the same outage (incident.triggered)");
w = waitOne();
const pd = await post("pagerduty", "pagerduty/incident-triggered.json", (b) => ({ "X-PagerDuty-Signature": "v1=" + createHmac("sha256", env.PAGERDUTY_WEBHOOK_SECRET).update(b).digest("hex") }));
say(`   delivery -> HTTP ${pd.status}`);
await w;
const r2 = done.at(-1); if (r2 instanceof Error) throw r2;
const pm = r2[0].report;
say(`   postmortem job: ${pm.job.related.length} related incident(s): ${pm.job.related.map((x) => `${x.title} [${x.status}, ${x.family}]`).join("; ")}`);
await hooks.close();

// dry-run outputs as written by the pipeline
const store = new Store(ROOT);
const get = (id, t) => JSON.parse(readFileSync(join(ROOT, ".exhumo", "incidents", id, "notify", `${t}.json`), "utf8"));
const slack = get(rep.incident.id, "slack"), jira = get(rep.incident.id, "jira"), note = get(pm.incident.id, "pagerduty");
writeFileSync(join(ROOT, "out", "slack.json"), JSON.stringify(slack.request, null, 2));
writeFileSync(join(ROOT, "out", "jira.json"), JSON.stringify(jira.request, null, 2));
writeFileSync(join(ROOT, "out", "pagerduty-note.json"), JSON.stringify(note.request, null, 2));
say(`5. Notifications (dry run: ${slack.dryRun && jira.dryRun && note.dryRun}):`);
say(`   Slack  ${slack.request.method} ${slack.request.url}: "${slack.request.body.blocks[0].text.text}" (${slack.request.body.blocks.length} blocks)`);
say(`   Jira   ${jira.request.method} ${jira.request.url}: ${jira.request.body.fields.project.key} "${jira.request.body.fields.summary}" labels ${jira.request.body.fields.labels.join(",")}`);
say(`   PagerDuty note ${note.request.method} ${note.request.url}`);
const dash = buildDashboard(store.all(), { days: 28 });
writeFileSync(join(ROOT, "out", "dashboard.json"), JSON.stringify(dash, null, 1));
const entry = dash.feed.find((x) => x.id === rep.incident.id);
say(`6. Dashboard entry: ${entry.status} · ${entry.title} · family ${entry.family} · ${entry.command}`);
say(`   KPIs: ${JSON.stringify(dash.kpis)}`);
say(`\nwrote ${join(ROOT, "out")}/{slack,jira,pagerduty-note,dashboard}.json and ${join(ROOT, ".exhumo", "incidents")}`);
export const demo = { rep, pm, slack, jira, note, dash };
