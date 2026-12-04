// exhumo cert-notify: a certificate where reviewers look. One certificate -> the exact requests for a GitHub PR comment
// (upserted by marker) and check run, a GitLab MR note and commit status, Slack (Block Kit), Jira (REST v3, ADF),
// Linear (GraphQL) and a generic signed webhook. Same rules as `exhumo notify` (lib/integrations/notify.mjs): secrets
// are ${ENV} placeholders, and nothing is sent unless .exhumo/config.yml says dry_run: false AND --send is given.
//
//   exhumo cert-notify <certificate.json> [--to github,github-check,gitlab,gitlab-status,slack,jira,linear,webhook]
//        [--repo owner/name] [--pr N] [--sha <head sha>] [--mr N] [--project id] [--send]
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import * as K from "./cert.mjs";
import { encodeCommentData } from "./comment-data.mjs";
import { currentPlan, allows, upsell, FEATURES } from "./plan.mjs";

const cut = (s, n) => { s = String(s ?? ""); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const MARKER = "<!-- exhumo-certificate -->";
/** the 5-second facts, worded once for every target */
export function certFacts(cert) {
  const c = cert.claim; const pc = `${+(c.confidence * 100).toFixed(1)}%`;
  const head = c.level === "fixed" ? "Proven by Exhumo" : c.level === "passes" ? "Exhumo: passes, NOT proven" : c.level === "reduced" ? "Exhumo: NOT a fix (rate reduced only)" : "Exhumo: NOT fixed";
  const sub = cert.subject || {};
  return { level: c.level, ok: c.level === "fixed", head,
    title: `${head}: ${sub.test || sub.title || "fix"}${sub.fixed?.commit ? ` @ ${String(sub.fixed.commit).slice(0, 10)}` : ""}`,
    before: `failed ${c.buggyFail}/${c.buggyRuns} seeds`, after: c.fixedFail ? `still failed ${c.fixedFail}/${c.fixedRuns} seeds` : `passed ${c.fixedRuns}/${c.fixedRuns} seeds`,
    claim: c.level === "fixed" ? `failure rate < ${K.fmtRate(c.fixedRateUpper)} at ${pc} (was >= ${K.fmtRate(c.buggyRateLower)})` : c.level === "passes" ? `not proven: ${c.runsNeeded ? `>= ${c.runsNeeded}` : "more"} passing runs needed` : "the failure still happens",
    recheck: `exhumo check-cert certificate.json`, id: K.shortId(cert.id), repo: sub.repo || null, statement: c.statement };
}
const commentBody = (cert) => `${MARKER}\n${K.summaryMd(cert)}\n${encodeCommentData(K.certCommentData(cert))}\n`;

export function githubComment(cert, cfg) {
  const repo = cfg.repo || "OWNER/REPO"; const n = cfg.pr || "PR_NUMBER";
  return { target: "github", method: "POST", url: `https://api.github.com/repos/${repo}/issues/${n}/comments`, headers: gh(cfg), body: { body: commentBody(cert) }, upsert: `edit the comment holding ${MARKER} instead of adding one` };
}
export function githubCheck(cert, cfg) {
  const f = certFacts(cert); const repo = cfg.repo || "OWNER/REPO";
  return { target: "github-check", method: "POST", url: `https://api.github.com/repos/${repo}/check-runs`, headers: gh(cfg),
    body: { name: "Exhumo certificate", head_sha: cfg.sha || "${GITHUB_SHA}", status: "completed", conclusion: f.ok ? "success" : f.level === "passes" ? "neutral" : "failure",
      output: { title: cut(`${f.head}: before ${f.before}, after ${f.after}`, 255), summary: cut(K.summaryMd(cert), 65000) } } };
}
const gh = (cfg) => ({ Authorization: `Bearer \${${cfg.token_env || "GITHUB_TOKEN"}}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" });
const glh = (cfg) => ({ "PRIVATE-TOKEN": `\${${cfg.token_env || "GITLAB_TOKEN"}}`, "Content-Type": "application/json" });
const glBase = (cfg) => `${(cfg.base_url || "https://gitlab.com").replace(/\/$/, "")}/api/v4/projects/${encodeURIComponent(cfg.project || cfg.project_id || "${CI_PROJECT_ID}")}`;
export function gitlabNote(cert, cfg) { return { target: "gitlab", method: "POST", url: `${glBase(cfg)}/merge_requests/${cfg.mr || "${CI_MERGE_REQUEST_IID}"}/notes`, headers: glh(cfg), body: { body: commentBody(cert) } }; }
export function gitlabStatus(cert, cfg) {
  const f = certFacts(cert);
  return { target: "gitlab-status", method: "POST", url: `${glBase(cfg)}/statuses/${cfg.sha || "${CI_COMMIT_SHA}"}`, headers: glh(cfg), body: { state: f.ok ? "success" : "failed", name: "exhumo-certificate", description: cut(`${f.head}: before ${f.before}, after ${f.after}`, 255) } };
}
export function slackCert(cert, cfg) {
  const f = certFacts(cert);
  return { target: "slack", method: "POST", url: `\${${cfg.webhook_url_env || "SLACK_WEBHOOK_URL"}}`, headers: { "Content-Type": "application/json" },
    body: { text: cut(`${f.head}: before ${f.before}, after ${f.after}`, 300), blocks: [
      { type: "header", text: { type: "plain_text", text: cut(`${f.ok ? "✅" : f.level === "passes" ? "⚠️" : "❌"} ${f.title}`, 150), emoji: true } },
      { type: "section", fields: [["Before (buggy)", f.before], ["After (fixed)", f.after], ["Claim", f.claim], ["Certificate", `\`${f.id}\`${f.repo ? ` · ${f.repo}` : ""}`]].map(([k, v]) => ({ type: "mrkdwn", text: cut(`*${k}*\n${v}`, 2000) })) },
      { type: "context", elements: [{ type: "mrkdwn", text: cut(`Re-check on any machine: \`${f.recheck}\``, 3000) }] }] } };
}
export function jiraCert(cert, cfg) {
  const f = certFacts(cert); const base = (cfg.base_url || "https://your-site.atlassian.net").replace(/\/$/, "");
  const p = (t) => ({ type: "paragraph", content: [{ type: "text", text: t }] });
  const doc = { type: "doc", version: 1, content: [p(`Before (buggy): ${f.before}`), p(`After (fixed): ${f.after}`), p(`Claim: ${f.claim}`), p(cut(f.statement, 2000)), { type: "paragraph", content: [{ type: "text", text: `Re-check: ${f.recheck} (certificate ${f.id})`, marks: [{ type: "code" }] }] }] };
  return cfg.issue
    ? { target: "jira", method: "POST", url: `${base}/rest/api/3/issue/${cfg.issue}/comment`, headers: jh(cfg), body: { body: doc } }
    : { target: "jira", method: "POST", url: `${base}/rest/api/3/issue`, headers: jh(cfg), body: { fields: { project: { key: cfg.project || "PROJ" }, issuetype: { name: cfg.issue_type || "Task" }, summary: cut(f.title, 255), description: doc, labels: cfg.labels || ["exhumo", "certificate"] } } };
}
const jh = (cfg) => ({ Authorization: `Basic \${base64(${cfg.email_env || "JIRA_EMAIL"}:${cfg.token_env || "JIRA_API_TOKEN"})}`, "Content-Type": "application/json", Accept: "application/json" });
export function linearCert(cert, cfg) {
  const f = certFacts(cert); const md = `**Before (buggy):** ${f.before}\n**After (fixed):** ${f.after}\n**Claim:** ${f.claim}\n\nRe-check: \`${f.recheck}\` (certificate \`${f.id}\`)`;
  const headers = { Authorization: `\${${cfg.token_env || "LINEAR_API_KEY"}}`, "Content-Type": "application/json" };
  return cfg.issue_id
    ? { target: "linear", method: "POST", url: "https://api.linear.app/graphql", headers, body: { query: "mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }", variables: { input: { issueId: cfg.issue_id, body: md } } } }
    : { target: "linear", method: "POST", url: "https://api.linear.app/graphql", headers, body: { query: "mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id url } } }", variables: { input: { teamId: cfg.team_id || "TEAM_ID", title: cut(f.title, 255), description: md } } } };
}
export function webhookCert(cert, cfg) {
  return { target: "webhook", method: "POST", url: cfg.url || "${EXHUMO_WEBHOOK_URL}", headers: { "Content-Type": "application/json", ...(cfg.secret_env ? { "X-Exhumo-Signature": `sha256=\${hmac(${cfg.secret_env}, body)}` } : {}) },
    body: { schema: "exhumo.notification/1", kind: "certificate", ...K.certCommentData(cert).certificate } };
}
export const CERT_TARGETS = { github: githubComment, "github-check": githubCheck, gitlab: gitlabNote, "gitlab-status": gitlabStatus, slack: slackCert, jira: jiraCert, linear: linearCert, webhook: webhookCert };

export async function cmdCertNotify({ pos, opt: o }) {
  if (!pos[0]) throw new Error("cert-notify <certificate.json> [--to github,github-check,gitlab,gitlab-status,slack,jira,linear,webhook] [--repo o/r --pr N --sha S] [--send]");
  const file = resolve(pos[0]); const cert = JSON.parse(readFileSync(file, "utf8"));
  const st = K.checkStructure(cert);
  if (!st.ok) throw new Error(`not sending an inconsistent certificate: ${st.problems.slice(0, 3).join("; ")}`);
  const { loadConfig, send } = await import("./integrations/notify.mjs");
  const cfg = loadConfig(); const conf = cfg.notify.targets;
  const env = process.env;
  const ctx = { repo: o.repo || env.GITHUB_REPOSITORY, pr: o.pr || (env.GITHUB_REF || "").match(/refs\/pull\/(\d+)\//)?.[1], sha: o.sha || env.GITHUB_SHA || env.CI_COMMIT_SHA, mr: o.mr || env.CI_MERGE_REQUEST_IID, project: o.project || env.CI_PROJECT_ID };
  const wanted = o.to ? String(o.to).split(",").map((s) => s.trim()).filter(Boolean) : [...Object.keys(conf).flatMap((k) => (k === "github" ? ["github", "github-check"] : k === "gitlab" ? ["gitlab", "gitlab-status"] : [k])).filter((k) => CERT_TARGETS[k])];
  const bad = wanted.filter((t) => !CERT_TARGETS[t]); if (bad.length) throw new Error(`unknown target(s) ${bad.join(", ")} (known: ${Object.keys(CERT_TARGETS).join(", ")})`);
  const reqs = wanted.map((t) => CERT_TARGETS[t](cert, { ...(conf[t.replace(/-(check|status)$/, "")] || {}), ...Object.fromEntries(Object.entries(ctx).filter(([, v]) => v)) }));
  const dry = cfg.notify.dry_run || !o.send;
  const dir = join(dirname(file), "notify"); mkdirSync(dir, { recursive: true });
  // plans (lib/plan.mjs): every request is built and kept as a preview; a target the plan does not include, or a
  // certificate of a private repository made on Free (issued.needs), is never sent
  const plan = currentPlan(); const gated = [];
  const sendable = (t) => { const base = t.replace(/-(check|status)$/, ""); if (cert.issued?.needs) return upsell("certify.private", plan, { done: "The request is kept as a preview." }); return allows(plan, `notify.${base}`) ? null : upsell(FEATURES[`notify.${base}`] ? `notify.${base}` : "notify.webhook", plan, { done: `The ${t} request is kept as a preview.` }); };
  const sent = [];
  for (const r of reqs) {
    const g = sendable(r.target); writeFileSync(join(dir, `${r.target}.json`), JSON.stringify(g ? { ...r, preview: true, gated: g.text } : r, null, 1) + "\n");
    if (g) gated.push({ target: r.target, ...g }); else if (!dry) sent.push(await send(r));
  }
  const f = certFacts(cert);
  return { code: 0, result: { dryRun: dry, targets: reqs.map((r) => r.target), dir, requests: o.json ? reqs : undefined, sent, gated, facts: f },
    text: `${f.head}: before ${f.before}, after ${f.after}\n${dry ? "dry run" : "sent"}: ${reqs.map((r) => `${r.target} (${r.method} ${r.url})`).join("\n  ") || "no target (pass --to, or add targets to .exhumo/config.yml)"}\nrequests written to ${dir}${dry ? "\nnothing was sent (dry run): set dry_run: false in .exhumo/config.yml and pass --send" : ""}${gated.map((g) => `\n${g.target}: preview only. ${g.text}`).join("")}` };
}
