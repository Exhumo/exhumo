// exhumo connect | ingest | notify | hooks | dashboard: the plug & play commands. main(cmd, argv) is called by the
// package's bin (bin/exhumo.mjs) or by the standalone bin/exhumo-int.mjs.
import { readFileSync } from "node:fs";
import { resolve, join, basename, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connectText } from "./connect.mjs";
import { PRODUCT } from "./product.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEMO = pathToFileURL([join(HERE, "..", "test", "demo.mjs"), join(HERE, "..", "..", "test", "integrations", "demo.mjs")].find((p) => { try { readFileSync(p); return true; } catch { return false; } }) || "missing-demo.mjs").href;

export const HELP = `exhumo connect | ingest | notify | hooks | dashboard

  exhumo connect                 what this repo is (CI, host, languages), what is connected, the next command
  exhumo connect github|gitlab|slack|teams|jira|linear|webhook [--dry-run] [--no-login] [--force]
        one command per system: writes the CI workflow and .exhumo/config.yml (environment variable NAMES only), gets
        the credential (OAuth device flow when EXHUMO_GITHUB_CLIENT_ID / EXHUMO_GITLAB_CLIENT_ID is set, else a pasted
        token, read hidden from the terminal or from a pipe) into ~/.exhumo/credentials.json (mode 600, never the repo).
        jira: --site https://x.atlassian.net --project KEY --email you@x; linear: --team <id>; webhook: --url https://...
  exhumo connect <system> --print [--base https://receiver.example.com]
        the manual steps. Inputs: github-actions gitlab-ci jenkins circleci buildkite sentry datadog newrelic otel
        pagerduty log. Outputs: slack teams jira linear pagerduty github gitlab webhook certify vscode mcp
  exhumo plan [--activate <licence> | --json]
        the plan in force (Free without a licence), what it includes and what the next plan adds
  exhumo ingest <file|url|-> [--format F] [--repro] [--send] [--root dir] [--ci <system>] [--json]
        normalizes a report, webhook payload, trace export or log into incidents (.exhumo/incidents), looks each up in
        the Crash Atlas and plans its reproduction job. --repro runs the job when it can run here. Formats: junit
        go-test-json sentry datadog newrelic otel pagerduty log (detected from content when omitted)
  exhumo notify [--id inc-... | --last] [--target slack] [--send]
        builds the notifications .exhumo/config.yml asks for. Dry run (prints the exact requests) unless the config
        says dry_run: false AND --send is given
  exhumo hooks [--port 8787] [--host 127.0.0.1] [--repro]
        webhook receiver: POST /hooks/<sentry|pagerduty|datadog|newrelic|otel|junit|go-test-json|log>, signatures checked
  exhumo dashboard [--port N] [--no-open] [--sample] [--days 28]
        the monitoring dashboard: \`exhumo ui\` opened on its Dashboard page (127.0.0.1, token, read-only)
  exhumo-int demo
        end-to-end, offline: Sentry webhook for grpc-go #6854 -> atlas -> replay -> Slack + Jira dry runs -> dashboard`;

export async function main(cmd, argv) {
const o = { _: [] };
for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (a === "-") o._.push(a); else if (a.startsWith("--")) { const k = a.slice(2); const n = argv[i + 1]; if (n === undefined || n.startsWith("--")) o[k] = true; else { o[k] = n; i++; } } else o._.push(a); }
const root = resolve(o.root || ".");
const say = (s) => process.stderr.write(s + "\n");


async function readInput(src) {
  if (src === "-") { const c = []; for await (const x of process.stdin) c.push(x); return { text: Buffer.concat(c).toString("utf8"), name: "stdin" }; }
  if (/^https?:\/\//.test(src)) {
    const r = await fetch(src, { redirect: "follow" }); if (!r.ok) throw new Error(`${src}: HTTP ${r.status}`);
    const t = await r.text(); if (t.length > 50e6) throw new Error("over 50 MB"); return { text: t, name: basename(new URL(src).pathname) || "download" };
  }
  return { text: readFileSync(src, "utf8"), name: basename(src) };
}

try {
  if (!cmd || cmd === "help" || cmd === "--help") { console.log(HELP); process.exit(0); }
  if (cmd === "connect") {
    const S = await import("./setup.mjs");
    const sys = o._[0];
    if (!sys) { const v = S.overview(root); if (o.json) console.log(JSON.stringify(v, null, 1)); else process.stdout.write(S.overviewText(v)); process.exit(0); }
    const extra = sys === "quarantine" ? (await import("../quarantine-ci.mjs")).quarantineSetup : null;   // the quarantine lane (opt-in)
    if (o.print || (!S.SETUPS[sys] && !extra)) { console.log(connectText(sys, { base: o.base, source: o.source, budget: o.budget })); process.exit(0); }
    if (o.paste === undefined && o["token-stdin"]) o.paste = true;
    const r = await S.connect(sys, { root, o, setup: extra });
    if (o.json) console.log(JSON.stringify({ ...r, files: r.files.map(({ text, ...f }) => f) }, null, 1)); else process.stdout.write(S.resultText(r));
    process.exit(0);
  }
  if (cmd === "plan") {
    const P = await import("../plan.mjs");
    if (o.activate) { const v = P.storeLicense(o.activate === true ? (await readInput("-")).text : o.activate); say(`exhumo plan: ${P.PLANS[v.plan].label} for ${v.org || "this machine"}, stored in ${v.file}`); }
    const p = P.currentPlan();
    if (o.json) console.log(JSON.stringify({ ...p, members: p.members === Infinity ? null : p.members }, null, 1)); else process.stdout.write(P.planText(p));
    process.exit(0);
  }
  if (cmd === "ingest") {
    if (!o._[0]) throw new Error("usage: exhumo ingest <file|url|-> [--format F] [--repro]");
    const { ingestText } = await import("./in/index.mjs"); const { processIncidents } = await import("./pipeline.mjs");
    const { text, name } = await readInput(o._[0]);
    const { format, incidents } = ingestText(text, { format: o.format, name, system: o.ci });
    say(`exhumo ingest: ${name} read as ${format}: ${incidents.length} incident${incidents.length === 1 ? "" : "s"}`);
    const out = await processIncidents(incidents, { root, repro: !!o.repro, sendNow: !!o.send, log: say });
    if (o.json) process.stdout.write(JSON.stringify({ ok: true, format, incidents: out.map((x) => ({ id: x.report.incident.id, fresh: x.fresh, job: x.report.job.kind, command: x.report.job.command, status: x.report.result.status, proof: x.report.result.proof.status, notify: x.notify.requests.map((r) => r.target), dryRun: x.notify.dryRun })) }, null, 1) + "\n");
    else {
      for (const x of out) console.log(`${x.report.incident.id}  ${x.report.result.proof.status.padEnd(16)} ${x.report.incident.title}\n  ${x.report.job.command || x.report.job.why}${x.report.result.status === "error" ? `\n  could not run here: ${String(x.report.result.error || "").trim().split("\n").filter(Boolean).pop() || "the command failed"} (run it from a checkout of the failing commit)` : x.report.result.status === "planned" && x.report.job.needs?.length ? `\n  needs: ${x.report.job.needs.join("; ")}` : ""}${x.notify.requests.length ? `\n  notify (${x.notify.dryRun ? "preview" : "sent"}): ${x.notify.requests.map((r) => r.target + (r.gated ? " (preview only: " + r.gated.needsLabel + " plan)" : "")).join(", ")}` : ""}`);
      const g = out.flatMap((x) => x.notify.requests.filter((r) => r.gated)).map((r) => r.gated.text);
      if (g.length) say(`exhumo: ${[...new Set(g)].join("\n        ")}`);
      if (out.length && out.every((x) => !x.notify.requests.length && x.notify.hint)) say(`exhumo: ${out[0].notify.hint}`);
      if (out.length) say("See them: exhumo ui   (Dashboard: every incident, its proof and the trend)");
    }
    process.exit(0);
  }
  if (cmd === "notify") {
    const { Store } = await import("./store.mjs"); const { loadConfig, plan, send } = await import("./notify.mjs");
    const st = new Store(root); let id = o.id || st.all()[0]?.incident.id;
    let r = id ? st.get(id) : null, local = false;
    if (!r) {
      // no incident yet: the newest local hunt (exhumo flaky / hunt on this machine) is the result to send
      const { Workspace } = await import(pathToFileURL(join(PRODUCT, "lib", "ui-data.mjs")).href); const { localRecords } = await import("./local-records.mjs");
      const { detectRepo } = await import("./detect.mjs");
      r = localRecords(new Workspace(root), { repo: detectRepo(root).remote?.name }).sort((a, b) => Date.parse(b.incident.timestamps.occurred) - Date.parse(a.incident.timestamps.occurred))[0];
      if (!r) throw new Error("nothing to send yet: run exhumo flaky -- go test ./... here, or exhumo ingest <CI report | log>");
      id = r.incident.id; local = true; say(`exhumo notify: the newest hunt on this machine (${r.local.hunt})`);
    }
    if (local) st.putNotify = () => {};
    const cfg = loadConfig(root);
    const p = plan({ incident: r.incident, lookup: r.lookup, job: r.job, result: r.result }, cfg);
    const reqs = p.requests.filter((x) => !o.target || x.target.startsWith(o.target));
    const dry = cfg.notify.dry_run || !o.send;
    if (p.skipped) say(`exhumo notify: ${p.skipped}`);
    if (p.hint) say(`exhumo notify: ${p.hint}`);
    for (const q of reqs) {
      if (q.gated) { console.log(`# ${q.target} (preview: ${q.gated.text})\n${q.method} ${q.url}\n\n${JSON.stringify(q.body ?? q.multipart, null, 2)}\n`); st.putNotify(id, q.target, { dryRun: true, gated: q.gated.needs, request: q, at: new Date().toISOString() }); continue; }
      if (dry) { console.log(`# ${q.target} (dry run${cfg.notify.dry_run ? ": config dry_run is true" : ": add --send"})\n${q.method} ${q.url}\n${Object.entries(q.headers || {}).map(([k, v]) => `${k}: ${v}`).join("\n")}\n\n${JSON.stringify(q.body ?? q.multipart, null, 2)}\n`); st.putNotify(id, q.target, { dryRun: true, request: q, at: new Date().toISOString() }); }
      else console.log(JSON.stringify(await send(q)));
    }
    process.exit(0);
  }
  if (cmd === "hooks") {
    const { createHooksServer } = await import("./hooks-server.mjs");
    const h = createHooksServer({ root, repro: !!o.repro, log: say });
    const port = await h.listen(+o.port || 8787, o.host || "127.0.0.1");
    say(`exhumo hooks: listening on http://${o.host || "127.0.0.1"}:${port}/hooks/<system>; writing to ${join(root, ".exhumo", "incidents")}. Secrets read from SENTRY_CLIENT_SECRET, PAGERDUTY_WEBHOOK_SECRET, EXHUMO_HOOK_TOKEN.`);
    await new Promise(() => {});
  }
  if (cmd === "dashboard" && !o.standalone) {
    // the dashboard lives in `exhumo ui` (one local server, one token, runs and incidents side by side)
    const { main: ui } = await import("../ui-cli.mjs");
    return ui("ui", [...argv.filter((a) => a !== "--standalone"), "--page", "dashboard"]);
  }
  if (cmd === "dashboard") {
    const { createDashboardServer } = await import("./dashboard-server.mjs");
    const d = createDashboardServer({ root, sample: !!o.sample, days: +o.days || 28 });
    const { url } = await d.listen(o.port);
    say(`exhumo dashboard: ${url}\n  ${o.sample ? "SAMPLE DATA (fictional team)" : `reading ${join(root, ".exhumo", "incidents")}`}; read-only, local only. Ctrl+C to stop.`);
    if (!o["no-open"]) { try { const { openBrowser } = await import(pathToFileURL(join(PRODUCT, "lib", "ui-server.mjs")).href); openBrowser(url); } catch {} }
    await new Promise(() => {});
  }
  if (cmd === "demo") { await import(DEMO); }
  else { console.error(`unknown command ${cmd}\n\n${HELP}`); process.exit(64); }
} catch (e) { console.error(`exhumo ${cmd}: ${e.message}`); process.exit(3); }
}
