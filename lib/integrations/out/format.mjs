// Output formatters: one report (incident + atlas lookup + job + result) -> the exact HTTP request each system
// expects. Pure functions: secrets appear only as ${ENV_NAME} placeholders, filled in by notify at send time.
//   slack (incoming webhook, Block Kit) · teams (Workflows webhook, Adaptive Card 1.4) · jira (REST v3 create issue,
//   ADF + attachment) · linear (GraphQL issueCreate + attachmentCreate) · pagerduty (REST incident note) ·
//   github (issue / PR comment) · gitlab (MR note / issue) · webhook (generic signed JSON)

import { cardModel, ladderText } from "./card.mjs";

const STATUS = {
  "fixed-and-proven": { label: "Fixed and proven", short: "fixed", emoji: ":large_blue_circle:" },
  explained: { label: "Explained", short: "explained", emoji: ":large_blue_square:" },
  reproduced: { label: "Reproduced", short: "reproduced", emoji: ":red_circle:" },
  pending: { label: "Not reproduced yet", short: "pending", emoji: ":white_circle:" },
};
export const SOURCE_LABEL = { "github-actions": "GitHub Actions", "gitlab-ci": "GitLab CI", jenkins: "Jenkins", circleci: "CircleCI", buildkite: "Buildkite", junit: "JUnit report", "go-test-json": "go test report",
  sentry: "Sentry", datadog: "Datadog", newrelic: "New Relic", otel: "OpenTelemetry", pagerduty: "PagerDuty", log: "log upload", local: "a hunt on this machine", quarantine: "the quarantine lane" };
const cut = (s, n) => { s = String(s ?? ""); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const tick = (s) => "`" + String(s).replace(/`/g, "'") + "`";
const httpsOnly = (u) => (/^https?:\/\//.test(u || "") ? u : null);

/** Everything a message needs, worded once. */
export function summarize({ incident: inc, lookup: lk, job, result }) {
  const proof = result?.proof || { status: "pending" };
  if (job?.kind === "postmortem") return summarizePostmortem({ incident: inc, job, proof });
  const st = STATUS[proof.status] || STATUS.pending;
  const fam = lk?.family;
  const rep = proof.reproduced;
  const where = inc.test ? `${inc.test.name}${inc.test.pkg ? ` (${inc.test.pkg})` : ""}` : inc.service?.name ? `service ${inc.service.name}` : inc.source.system;
  const headline = proof.status === "fixed-and-proven" && proof.fixed?.scope === "upstream"
    ? `Known bug, reproduced: fixed in ${fam?.library?.module?.split("/").pop() || "upstream"} ${proof.fixed.version}`
    : rep ? `Reproduced deterministically: ${cut(rep.signature || inc.stack?.message || inc.title, 90)}`
    : job?.kind === "postmortem" ? `Postmortem evidence for ${cut(inc.title, 90)}`
    : `Received, not reproduced yet: ${cut(inc.title, 90)}`;
  const facts = [
    ["Source", SOURCE_LABEL[inc.source.system] || inc.source.system],
    ["Where", where],
    ...(fam ? [["Known family", `${fam.id} (match ${fam.score})`]] : lk ? [["Crash Atlas", lk.verdict]] : []),
    ...(rep ? [["Seed / fingerprint", `${rep.seed} / ${rep.hash}${rep.reps > 1 ? ` (identical ${rep.reps}x)` : ""}`]] : []),
    ...(inc.source.system === "quarantine" && inc.tags?.["quarantine.after"] ? [["Caught from quarantine", `${inc.tags["quarantine.source"]} list; ${inc.tags["quarantine.after"]}`]] : []),
    ...(proof.explained ? [["Root cause", `${proof.explained.file}:${proof.explained.line}`]] : []),
    ...(proof.fixed ? [["Fix", proof.fixed.scope === "upstream" ? `${fam?.library?.module} ${proof.fixed.version} (${proof.fixed.ref}); fixed build ${proof.fixed.seeds - proof.fixed.failed}/${proof.fixed.seeds} seeds pass` : `${proof.fixed.commit || "fix"}: ${proof.fixed.failed}/${proof.fixed.seeds} seeds fail`]] : []),
    ...(inc.repo?.commit ? [["Commit", `${inc.repo.name || ""}@${inc.repo.commit.slice(0, 12)}`]] : []),
  ];
  const next = proof.status === "fixed-and-proven" && proof.fixed?.scope === "upstream" ? `Upgrade ${fam.library.module} to ${proof.fixed.version} or later, then run \`exhumo verify-fix\` on your build.`
    : proof.status === "reproduced" ? "Run `exhumo explain` on the seed to locate the preempted goroutine."
    : job?.kind === "postmortem" ? `${(job.related || []).length} incident(s) of the same service in the 6 h before the alert.`
    : job?.needs?.length ? `Needs: ${job.needs.join("; ")}.` : "";
  return { st, status: proof.status, headline, facts, replay: rep?.command || (fam?.replay ? job?.command : null), next, fam, inc, job, proof,
    links: [...(inc.links || []), ...(fam?.issue?.url ? [{ label: fam.issue.ref, url: fam.issue.url }] : [])].filter((l) => httpsOnly(l.url)) };
}

function summarizePostmortem({ incident: inc, job, proof }) {
  const rel = job.related || [];
  const best = rel.map((r) => r.status).sort((a, b) => Object.keys(STATUS).indexOf(a) - Object.keys(STATUS).indexOf(b))[0] || "pending";
  const fams = [...new Set(rel.map((r) => r.family).filter(Boolean))];
  return { st: { ...STATUS[best] || STATUS.pending, label: rel.length ? `best related proof: ${(STATUS[best] || STATUS.pending).label.toLowerCase()}` : "no related incident" }, status: best, proof,
    headline: `Postmortem evidence: ${rel.length} incident${rel.length === 1 ? "" : "s"} before "${cut(inc.title, 80)}"`,
    facts: [["Alert", `${inc.source.system} ${inc.tags?.number ? "#" + inc.tags.number : inc.source.id}`], ["Service", inc.service?.name || "?"],
      ...rel.slice(0, 6).map((r) => [r.occurred?.slice(11, 16) + " UTC", `${cut(r.title, 90)}: ${(STATUS[r.status] || STATUS.pending).label.toLowerCase()}${r.family ? ` (${r.family})` : ""}`])],
    replay: null, next: fams.length ? `Root-cause candidate${fams.length > 1 ? "s" : ""}: ${fams.join(", ")}. Each incident links to its replay and proof in the dashboard.` : "No crash recorded for this service in the 6 h before the alert: check the error tracker connection (exhumo connect sentry).",
    fam: null, inc, job, links: (inc.links || []).filter((l) => httpsOnly(l.url)) };
}

const footer = (s) => `Reproduced by Exhumo${s.replay ? ` · replay: ${tick(s.replay)}` : ""}${s.proof.reproduced ? ` · fingerprint ${tick(s.proof.reproduced.hash)}` : ""}`;

/** Markdown body shared by GitHub, GitLab and Linear. `marker` lets a later run edit the same comment. */
export function markdown(r, { marker = true } = {}) {
  const s = summarize(r);
  return [marker ? `<!-- exhumo:${r.incident.id} -->` : "", `### ${s.headline}`, "", `**${s.st.label}** · ${ladderText(cardModel(r))}`, "",
    "| | |", "|---|---|", ...s.facts.map(([k, v]) => `| ${k} | ${String(v).replace(/\|/g, "\\|")} |`), "",
    ...(s.replay ? ["Replay it (same seed, same output, every time):", "```sh", s.replay, "```", ""] : []),
    ...(s.job?.kind === "postmortem" && s.job.related?.length ? ["Related incidents:", ...s.job.related.map((x) => `- ${x.occurred?.slice(0, 16).replace("T", " ")} ${x.title} — **${x.status}**${x.family ? ` (${x.family})` : ""}`), ""] : []),
    ...(r.incident.stack?.raw ? ["<details><summary>Stack as received</summary>", "", "```", cut(r.incident.stack.raw, 3000), "```", "</details>", ""] : []),
    s.next, "", s.links.map((l) => `[${l.label}](${l.url})`).join(" · "), "", `<sub>${footer(s)}</sub>`].filter((x, i, a) => !(x === "" && a[i - 1] === "")).join("\n").trim() + "\n";
}

// ------------------------------------------------------------------ Slack (Block Kit, incoming webhook)
export function slack(r, cfg = {}) {
  const s = summarize(r);
  const blocks = [
    { type: "header", text: { type: "plain_text", text: cut(s.headline, 150), emoji: true } },
    { type: "section", fields: s.facts.slice(0, 10).map(([k, v]) => ({ type: "mrkdwn", text: cut(`*${k}*\n${v}`, 2000) })) },
    ...(s.replay ? [{ type: "section", text: { type: "mrkdwn", text: cut(`*Replay* (same seed, same output, every time)\n\`\`\`${s.replay}\`\`\``, 3000) } }] : []),
    ...(s.job?.kind === "postmortem" && s.job.related?.length ? [{ type: "section", text: { type: "mrkdwn", text: cut(s.job.related.map((x) => `• ${x.title} — *${x.status}*`).join("\n"), 3000) } }] : []),
    ...(s.next ? [{ type: "section", text: { type: "mrkdwn", text: cut(s.next, 3000) } }] : []),
    { type: "context", elements: [{ type: "mrkdwn", text: cut(`${s.st.emoji} ${s.st.label} · ${ladderText(cardModel(r))} · ${r.incident.id}`, 3000) }] },
    ...(s.links.length ? [{ type: "actions", elements: s.links.slice(0, 5).map((l, i) => ({ type: "button", action_id: `exhumo-link-${i}`, text: { type: "plain_text", text: cut(l.label, 75) }, url: cut(l.url, 3000) })) }] : []),
  ];
  return { target: "slack", method: "POST", url: `\${${cfg.webhook_url_env || "SLACK_WEBHOOK_URL"}}`, headers: { "Content-Type": "application/json" }, body: { text: cut(`${s.headline} (${s.st.label})`, 3000), blocks } };
}

// ------------------------------------------------------------------ Microsoft Teams (Adaptive Card via Workflows webhook)
export function teams(r, cfg = {}) {
  const s = summarize(r);
  const card = { $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.4",
    body: [
      { type: "TextBlock", text: s.headline, weight: "Bolder", size: "Medium", wrap: true },
      { type: "TextBlock", text: s.st.label, color: s.status === "fixed-and-proven" ? "Accent" : s.status === "pending" ? "Default" : "Attention", spacing: "None" },
      { type: "TextBlock", text: ladderText(cardModel(r)), isSubtle: true, spacing: "None", wrap: true },
      { type: "FactSet", facts: s.facts.map(([title, value]) => ({ title, value: String(value) })) },
      ...(s.replay ? [{ type: "TextBlock", text: "Replay", weight: "Bolder" }, { type: "TextBlock", text: s.replay, fontType: "Monospace", wrap: true }] : []),
      ...(s.next ? [{ type: "TextBlock", text: s.next, wrap: true }] : []),
    ],
    actions: s.links.slice(0, 5).map((l) => ({ type: "Action.OpenUrl", title: l.label, url: l.url })) };
  return { target: "teams", method: "POST", url: `\${${cfg.webhook_url_env || "TEAMS_WEBHOOK_URL"}}`, headers: { "Content-Type": "application/json" },
    body: { type: "message", attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", contentUrl: null, content: card }] } };
}

// ------------------------------------------------------------------ Jira (REST v3: create issue with ADF, then attach the proof bundle)
const adfText = (text, marks) => ({ type: "text", text: String(text), ...(marks ? { marks } : {}) });
export function adf(r) {
  const s = summarize(r);
  const content = [
    { type: "paragraph", content: [adfText(s.st.label + ". ", [{ type: "strong" }]), adfText(s.headline)] },
    { type: "table", attrs: { isNumberColumnEnabled: false, layout: "default" }, content: s.facts.map(([k, v]) => ({ type: "tableRow", content: [
      { type: "tableHeader", content: [{ type: "paragraph", content: [adfText(k)] }] }, { type: "tableCell", content: [{ type: "paragraph", content: [adfText(v)] }] }] })) },
    ...(s.replay ? [{ type: "paragraph", content: [adfText("Replay (same seed, same output, every time):")] }, { type: "codeBlock", attrs: { language: "shell" }, content: [adfText(s.replay)] }] : []),
    ...(r.incident.stack?.raw ? [{ type: "expand", attrs: { title: "Stack as received" }, content: [{ type: "codeBlock", attrs: {}, content: [adfText(cut(r.incident.stack.raw, 8000))] }] }] : []),
    ...(s.next ? [{ type: "paragraph", content: [adfText(s.next)] }] : []),
    ...(s.links.length ? [{ type: "bulletList", content: s.links.map((l) => ({ type: "listItem", content: [{ type: "paragraph", content: [adfText(l.label, [{ type: "link", attrs: { href: l.url } }])] }] })) }] : []),
    { type: "paragraph", content: [adfText(footer(s).replace(/`/g, ""), [{ type: "em" }])] },
  ];
  return { type: "doc", version: 1, content };
}
export function jira(r, cfg = {}) {
  const s = summarize(r);
  const base = (cfg.base_url || "https://your-site.atlassian.net").replace(/\/$/, "");
  const auth = `Basic \${base64(${cfg.email_env || "JIRA_EMAIL"}:${cfg.token_env || "JIRA_API_TOKEN"})}`;
  const create = { target: "jira", method: "POST", url: `${base}/rest/api/3/issue`, headers: { Authorization: auth, "Content-Type": "application/json", Accept: "application/json" },
    body: { fields: { project: { key: cfg.project || "PROJ" }, issuetype: { name: cfg.issue_type || "Bug" }, summary: cut(`[exhumo] ${s.headline}`, 255), description: adf(r),
      labels: [...(cfg.labels || ["exhumo"]), `exhumo-${s.status}`].map((l) => l.replace(/\s+/g, "-")), ...(cfg.priority ? { priority: { name: cfg.priority } } : {}) } } };
  const attach = r.bundle ? { target: "jira-attachment", method: "POST", url: `${base}/rest/api/3/issue/{key from the create response}/attachments`, headers: { Authorization: auth, "X-Atlassian-Token": "no-check" }, multipart: { file: r.bundle } } : null;
  return attach ? [create, attach] : [create];
}

// ------------------------------------------------------------------ Linear (GraphQL)
const LINEAR_CREATE = "mutation IssueCreate($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url } } }";
const LINEAR_ATTACH = "mutation AttachmentCreate($input: AttachmentCreateInput!) { attachmentCreate(input: $input) { success attachment { id url } } }";
export function linear(r, cfg = {}) {
  const s = summarize(r);
  const headers = { Authorization: `\${${cfg.token_env || "LINEAR_API_KEY"}}`, "Content-Type": "application/json" };
  const out = [{ target: "linear", method: "POST", url: "https://api.linear.app/graphql", headers,
    body: { query: LINEAR_CREATE, variables: { input: { teamId: cfg.team_id || "TEAM_ID", title: cut(s.headline, 255), description: markdown(r, { marker: false }), priority: s.status === "reproduced" ? 2 : 3, ...(cfg.label_ids ? { labelIds: cfg.label_ids } : {}) } } } }];
  const proofUrl = httpsOnly(r.proofUrl);
  if (proofUrl) out.push({ target: "linear-attachment", method: "POST", url: "https://api.linear.app/graphql", headers, body: { query: LINEAR_ATTACH, variables: { input: { issueId: "{issue.id from the create response}", title: "Exhumo proof", url: proofUrl, subtitle: s.st.label } } } });
  return out;
}

// ------------------------------------------------------------------ PagerDuty (REST: add a note to the incident)
export function pagerduty(r, cfg = {}) {
  const s = summarize(r);
  const pdId0 = r.incident.tags?.["pagerduty.incident"] || r.pagerdutyIncident; const pdId = /^[A-Za-z0-9]{1,40}$/.test(String(pdId0 || "")) ? pdId0 : "{incident id}";
  const content = cut([`Exhumo: ${s.headline} (${s.st.label})`, ...s.facts.map(([k, v]) => `${k}: ${v}`), s.replay ? `Replay: ${s.replay}` : "", s.next].filter(Boolean).join("\n"), 2000);
  return { target: "pagerduty", method: "POST", url: `https://api.pagerduty.com/incidents/${pdId}/notes`,
    headers: { Authorization: `Token token=\${${cfg.token_env || "PAGERDUTY_API_TOKEN"}}`, From: cfg.from || "oncall@example.com", "Content-Type": "application/json", Accept: "application/json" },
    body: { note: { content } } };
}

// ------------------------------------------------------------------ GitHub / GitLab comments and issues
// a repository name or number from an incident (a webhook payload, a CI log) goes into a URL that send() fills with
// secrets: only plain owner/name and digits, so that it can neither change the path nor carry a ${VAR}
const ghRepo = (x) => (typeof x === "string" && /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(x) && !x.split("/").includes("..") ? x : null);
export function github(r, cfg = {}) {
  const repo = ghRepo(cfg.repo) || ghRepo(r.incident.repo?.name) || "OWNER/REPO"; const n0 = cfg.number || r.prNumber; const n = /^\d{1,10}$/.test(String(n0 ?? "")) ? n0 : null;
  const headers = { Authorization: `Bearer \${${cfg.token_env || "GITHUB_TOKEN"}}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  const main = n ? { target: "github", method: "POST", url: `https://api.github.com/repos/${repo}/issues/${n}/comments`, headers, body: { body: markdown(r) }, upsert: `edit the comment holding <!-- exhumo:${r.incident.id} --> instead of adding one` }
    : { target: "github", method: "POST", url: `https://api.github.com/repos/${repo}/issues`, headers, body: { title: cut(summarize(r).headline, 256), body: markdown(r), labels: cfg.labels || ["exhumo"] } };
  const sha = r.incident.repo?.commit;
  // a check run belongs on a commit CI tested, not on a production release commit
  return cfg.check_run && sha && r.incident.source?.kind === "test-failure" && /^[0-9a-f]{7,40}$/.test(sha) ? [main, githubCheck(r, cfg)] : main;
}
/** Checks API: one completed check run on the failing commit, with the same card as the comment. */
export function githubCheck(r, cfg = {}) {
  const repo = ghRepo(cfg.repo) || ghRepo(r.incident.repo?.name) || "OWNER/REPO"; const s = summarize(r);
  return { target: "github-check", method: "POST", url: `https://api.github.com/repos/${repo}/check-runs`,
    headers: { Authorization: `Bearer \${${cfg.token_env || "GITHUB_TOKEN"}}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    body: { name: "Exhumo", head_sha: r.incident.repo.commit, status: "completed", conclusion: s.status === "fixed-and-proven" ? "success" : "neutral",
      ...(r.incident.source?.url ? { details_url: r.incident.source.url } : {}), external_id: r.incident.id,
      output: { title: cut(`${s.st.label}: ${s.headline}`, 255), summary: cut(markdown(r, { marker: false }), 65000) } } };
}
export function gitlab(r, cfg = {}) {
  const base = (cfg.base_url || "https://gitlab.com").replace(/\/$/, ""); const pid = encodeURIComponent(cfg.project_id || r.incident.repo?.name || "group/project");
  const headers = { "PRIVATE-TOKEN": `\${${cfg.token_env || "GITLAB_TOKEN"}}`, "Content-Type": "application/json" };
  const mr = cfg.mr_iid || (r.incident.repo?.ref || "").replace(/^!/, "");
  const main = mr && /^\d+$/.test(mr) ? { target: "gitlab", method: "POST", url: `${base}/api/v4/projects/${pid}/merge_requests/${mr}/notes`, headers, body: { body: markdown(r) } }
    : { target: "gitlab", method: "POST", url: `${base}/api/v4/projects/${pid}/issues`, headers, body: { title: cut(summarize(r).headline, 255), description: markdown(r), labels: (cfg.labels || ["exhumo"]).join(",") } };
  const sha = r.incident.repo?.commit;
  if (!cfg.commit_status || !sha || r.incident.source?.kind !== "test-failure" || !/^[0-9a-f]{7,40}$/.test(sha)) return main;
  // Commit status API: GitLab's equivalent of a check run, shown on the pipeline and the MR
  const s = summarize(r);
  return [main, { target: "gitlab-status", method: "POST", url: `${base}/api/v4/projects/${pid}/statuses/${sha}`, headers,
    body: { state: s.status === "fixed-and-proven" ? "success" : "failed", name: "exhumo", description: cut(`${s.st.label}: ${s.headline}`, 255), ...(r.incident.source?.url ? { target_url: r.incident.source.url } : {}) } }];
}

// ------------------------------------------------------------------ generic webhook
export function webhook(r, cfg = {}) {
  const s = summarize(r);
  return { target: "webhook", method: "POST", url: cfg.url || "${EXHUMO_WEBHOOK_URL}", headers: { "Content-Type": "application/json", ...(cfg.secret_env ? { "X-Exhumo-Signature": `sha256=\${hmac(${cfg.secret_env}, body)}` } : {}) },
    body: { schema: "exhumo.notification/1", status: s.status, headline: s.headline, replay: s.replay, incident: r.incident, lookup: r.lookup, job: r.job && { id: r.job.id, kind: r.job.kind, command: r.job.command, needs: r.job.needs }, result: r.result } };
}

export const FORMATTERS = { slack, teams, jira, linear, pagerduty, github, gitlab, webhook };
export { cardModel, ladderText };
