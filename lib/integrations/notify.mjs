// exhumo notify: send each result where the team already looks, from one file, .exhumo/config.yml.
// Dry run unless BOTH the config says `dry_run: false` AND the command line says --send: a dry run writes the exact
// requests (secrets as ${ENV} placeholders) to .exhumo/incidents/<id>/notify/<target>.json and prints them.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import { parseYaml } from "./yaml.mjs";
import { FORMATTERS } from "./out/format.mjs";
import { sendEnv } from "./credentials.mjs";
import { currentPlan, allows, upsell } from "../plan.mjs";

export const DEFAULT_CONFIG = `# .exhumo/config.yml: where Exhumo reports what it reproduced. Secrets are never written here, only the names of
# environment variables that hold them. Nothing is sent until dry_run is false AND you pass --send.
notify:
  dry_run: true
  on: [reproduced, explained, fixed-and-proven]   # proof statuses that notify; add "pending" to hear about everything
  slack:
    webhook_url_env: SLACK_WEBHOOK_URL            # Slack app > Incoming Webhooks > Add New Webhook
  # teams:
  #   webhook_url_env: TEAMS_WEBHOOK_URL          # Teams channel > Workflows > "Post to a channel when a webhook request is received"
  jira:
    base_url: https://your-site.atlassian.net
    project: PLAT
    issue_type: Bug
    email_env: JIRA_EMAIL
    token_env: JIRA_API_TOKEN                     # id.atlassian.com > Security > API tokens (account needs Create issues)
    labels: [exhumo, flaky]
  # linear:
  #   team_id: 00000000-0000-0000-0000-000000000000
  #   token_env: LINEAR_API_KEY                    # Settings > Security & access > Personal API keys
  # pagerduty:
  #   token_env: PAGERDUTY_API_TOKEN               # notes on the incident that triggered a postmortem job
  #   from: oncall@example.com
  # github:
  #   token_env: GITHUB_TOKEN                      # issues: write, pull_requests: write
  # gitlab:
  #   base_url: https://gitlab.com
  #   token_env: GITLAB_TOKEN                      # scope: api
  # webhook:
  #   url: https://hooks.example.com/exhumo
  #   secret_env: EXHUMO_WEBHOOK_SECRET            # X-Exhumo-Signature: sha256=<HMAC of the body>
`;

// Without a config file nothing is targeted: DEFAULT_CONFIG documents every option, and `exhumo connect <system>`
// writes the real one. (0.3 planned Slack and Jira requests against placeholders, which read as if they were set up.)
export function loadConfig(root = process.cwd()) {
  const f = join(root, ".exhumo", "config.yml");
  const c = (existsSync(f) ? parseYaml(readFileSync(f, "utf8")) : { notify: { dry_run: true } }) || {};
  const n = c.notify || {};
  return { file: existsSync(f) ? f : null, repo: c.repo || {}, dashboard: c.dashboard || {}, notify: { dry_run: n.dry_run !== false, on: n.on || ["reproduced", "explained", "fixed-and-proven"], targets: Object.fromEntries(Object.entries(n).filter(([k, v]) => FORMATTERS[k] && v && typeof v === "object")) } };
}

/** Build every request this report should produce under this config. Requests to an output the plan does not
 * include are still built (a preview the user can read) and carry `gated`: notify shows them, never sends them. */
export function plan(report, cfg, { plan: p = currentPlan() } = {}) {
  const status = report.result?.proof?.status || "pending";
  const postmortem = report.job?.kind === "postmortem";
  if (!cfg.notify.on.includes(status) && !postmortem) return { status, skipped: `status ${status} is not in notify.on`, requests: [] };
  const reqs = [];
  for (const [name, tcfg] of Object.entries(cfg.notify.targets)) {
    if (name === "pagerduty" && !report.incident.tags?.["pagerduty.incident"] && !report.pagerdutyIncident) continue;   // notes need an incident
    const g = allows(p, `notify.${name}`) ? null : upsell(`notify.${name}`, p, { done: `The ${name} request is built and kept as a preview (exhumo notify --last shows it).` });
    reqs.push(...[].concat(FORMATTERS[name](report, tcfg)).map((r) => (g ? { ...r, gated: g } : r)));
  }
  return { status, requests: reqs, hint: Object.keys(cfg.notify.targets).length ? null : "no output connected yet: exhumo connect slack | github | gitlab | jira | linear" };
}

// ---- sending (never exercised by the tests; no request leaves unless dry_run: false and --send) ----
function fill(s, env) {
  return String(s)
    .replace(/\$\{base64\((\w+):(\w+)\)\}/g, (_, a, b) => { need(env, a); need(env, b); return Buffer.from(`${env[a]}:${env[b]}`).toString("base64"); })
    .replace(/\$\{(\w+)\}/g, (_, k) => need(env, k));
}
const need = (env, k) => { if (!env[k]) throw new Error(`environment variable ${k} is not set`); return env[k]; };
export async function send(req, { env = sendEnv(), fetchImpl = globalThis.fetch } = {}) {
  if (req.gated) return { target: req.target, skipped: req.gated.text, gated: req.gated.needs };
  if (req.multipart) return { target: req.target, skipped: "attachments are uploaded by the hosted service or `exhumo notify --attach` (not in this prototype)" };
  if (/\{[^}]*response\}/.test(req.url) || JSON.stringify(req.body).includes("from the create response}")) return { target: req.target, skipped: "depends on a previous response" };
  const body = JSON.stringify(req.body);
  const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, /hmac\((\w+), body\)/.test(v) ? "sha256=" + createHmac("sha256", need(env, v.match(/hmac\((\w+)/)[1])).update(body).digest("hex") : fill(v, env)]));
  // the filled URL can hold a secret (a Slack or Teams webhook URL): never let it reach an error message or the store
  let res; try { res = await fetchImpl(fill(req.url, env), { method: req.method, headers, body }); }
  catch (e) { if (/environment variable \w+ is not set/.test(e.message)) throw e; throw new Error(`${req.target}: the request failed (${e.cause?.code || e.name || "network error"})`); }
  return { target: req.target, status: res.status, ok: res.ok, body: (await res.text()).slice(0, 2000) };
}
