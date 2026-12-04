// exhumo connect <system>: the exact steps to plug a system in, inputs and outputs. Printed, never executed.
import { CI_SNIPPETS } from "./in/ci.mjs";
import { DATADOG_TEMPLATE, NEWRELIC_TEMPLATE } from "./in/trackers.mjs";
import { quarantineSteps } from "../quarantine-ci.mjs";

const HOOK = (s, base) => `${base || "https://<your exhumo receiver>"}/hooks/${s}`;
const ciSteps = (name, where) => [
  `Make the test step write a machine-readable report: gotestsum --junitfile report.xml --jsonfile go-test.json -- ./... (or keep your JUnit XML: any runner's works).`,
  `Add this ${where} (runs only when tests fail; needs no token):\n\n${CI_SNIPPETS[name]}`,
  `Optional: commit .exhumo/config.yml (exhumo connect slack|jira|...) so results reach your channel and tracker.`,
];

export const SYSTEMS = {
  "github-actions": { dir: "in", name: "GitHub Actions", steps: () => ciSteps("github-actions", "step to the job after the tests").slice(1) },
  "gitlab-ci": { dir: "in", name: "GitLab CI", steps: () => ciSteps("gitlab-ci", "to .gitlab-ci.yml") },
  jenkins: { dir: "in", name: "Jenkins", steps: () => ciSteps("jenkins", "to the Jenkinsfile (JUnit plugin)") },
  circleci: { dir: "in", name: "CircleCI", steps: () => ciSteps("circleci", "to .circleci/config.yml") },
  buildkite: { dir: "in", name: "Buildkite", steps: () => ciSteps("buildkite", "to .buildkite/pipeline.yml") },
  sentry: { dir: "in", name: "Sentry", steps: (o) => [
    `Sentry > Settings > Developer Settings > Custom Integrations > Create New Integration > Internal Integration.\n  Webhook URL: ${HOOK("sentry", o.base)}   Permissions: Issue & Event = Read   Webhooks: check "issue" and "error"; enable "Alert Rule Action".`,
    `Copy its Client Secret into the receiver's environment: SENTRY_CLIENT_SECRET=... (every delivery's Sentry-Hook-Signature is checked against it).`,
    `Alerts > your issue alert > add action "Send a notification via <your integration>" (event_alert carries the full stack).`] },
  datadog: { dir: "in", name: "Datadog", steps: (o) => [
    `Integrations > Webhooks > New: URL ${HOOK("datadog", o.base)}, custom header {"X-Exhumo-Token": "<EXHUMO_HOOK_TOKEN>"}, payload:\n${JSON.stringify(DATADOG_TEMPLATE, null, 2)}`,
    `In the Error Tracking / log monitor's message, include the stack ({{log.attributes.error.stack}} or your attribute) and add @webhook-exhumo.`] },
  newrelic: { dir: "in", name: "New Relic", steps: (o) => [
    `Alerts > Destinations > Webhook: URL ${HOOK("newrelic", o.base)}, header X-Exhumo-Token: <EXHUMO_HOOK_TOKEN>.`,
    `Workflows > your workflow > Notify > Webhook, payload template:\n${NEWRELIC_TEMPLATE}`] },
  otel: { dir: "in", name: "OpenTelemetry", steps: (o) => [
    `Export the failing traces as OTLP/JSON (Collector "file" exporter, or your backend's trace export) and run: exhumo ingest traces.json`,
    `Or point a Collector "otlphttp" exporter at ${HOOK("otel", o.base)} with header X-Exhumo-Token (error traces only: add a "filter" processor on status.code == ERROR).`] },
  pagerduty: { dir: "in+out", name: "PagerDuty", steps: (o) => [
    `Integrations > Generic Webhooks (v3) > New Webhook: URL ${HOOK("pagerduty", o.base)}, events: incident.triggered, incident.reopened. Copy the signing secret to PAGERDUTY_WEBHOOK_SECRET.`,
    `To get postmortem notes back on the incident: a REST API key (read-write) in PAGERDUTY_API_TOKEN and, in .exhumo/config.yml, notify.pagerduty: {token_env: PAGERDUTY_API_TOKEN, from: <your PagerDuty login email>}.`] },
  log: { dir: "in", name: "Logs", steps: () => [`exhumo ingest service.log   (or: kubectl logs deploy/api --previous | exhumo ingest -)`] },
  slack: { dir: "out", name: "Slack", steps: () => [`Slack > your app (or create one) > Incoming Webhooks > Add New Webhook to Workspace, pick the channel.`, `export SLACK_WEBHOOK_URL=...  and add to .exhumo/config.yml:\n  notify:\n    slack: { webhook_url_env: SLACK_WEBHOOK_URL }`, `exhumo notify --last   (dry run: prints the Block Kit message)`] },
  teams: { dir: "out", name: "Microsoft Teams", steps: () => [`Teams channel > ... > Workflows > "Post to a channel when a webhook request is received"; copy the URL.`, `export TEAMS_WEBHOOK_URL=...  and add notify.teams: { webhook_url_env: TEAMS_WEBHOOK_URL }`] },
  jira: { dir: "out", name: "Jira", steps: () => [`Create an API token at id.atlassian.com > Security > API tokens (the account needs "Create issues" in the project).`, `export JIRA_EMAIL=... JIRA_API_TOKEN=...  and add:\n  notify:\n    jira: { base_url: https://<site>.atlassian.net, project: PLAT, issue_type: Bug, email_env: JIRA_EMAIL, token_env: JIRA_API_TOKEN }`] },
  linear: { dir: "out", name: "Linear", steps: () => [`Linear > Settings > Security & access > Personal API keys > New key; find your team id with { teams { nodes { id name } } }.`, `export LINEAR_API_KEY=...  and add notify.linear: { team_id: <uuid>, token_env: LINEAR_API_KEY }`] },
  github: { dir: "in+out", name: "GitHub", steps: () => ["PR comments come from the Exhumo Action (exhumo connect github-actions). For issues outside CI: notify.github: { token_env: GITHUB_TOKEN } with a token that has issues: write."] },
  gitlab: { dir: "out", name: "GitLab", steps: () => [`Project > Settings > Access tokens: role Reporter, scope api. export GITLAB_TOKEN=...`, `notify.gitlab: { base_url: https://gitlab.com, token_env: GITLAB_TOKEN }  (MR note when the incident came from a merge-request pipeline, else an issue)`] },
  webhook: { dir: "out", name: "Any HTTP endpoint", steps: () => [`notify.webhook: { url: https://hooks.example.com/exhumo, secret_env: EXHUMO_WEBHOOK_SECRET }  body schema exhumo.notification/1, signed X-Exhumo-Signature: sha256=<HMAC>`] },
  certify: { dir: "out", name: "Fix certificates (Proven by Exhumo)", steps: () => [
    `GitHub: in the PR workflow (permissions: pull-requests: write, checks: write), after actions/checkout with fetch-depth: 0:\n  - uses: <exhumo checkout>/action/certify\n    with: { package: ./cache, test-args: "-test.run ^TestConcurrentGet$ -test.timeout 60s" }\n  It posts one PR comment (badge, before/after, certificate) and an "Exhumo certificate" check run.`,
    `GitLab: a merge-request job: npx exhumo certify --repo . --buggy-commit $CI_MERGE_REQUEST_DIFF_BASE_SHA --fixed-commit $CI_COMMIT_SHA --pkg ./cache -o cert -- <test args>; then npx exhumo cert-notify cert/certificate.json --to gitlab,gitlab-status --send (GITLAB_TOKEN, dry_run: false in .exhumo/config.yml); artifacts: cert/.`,
    `Slack / Jira / Linear: exhumo cert-notify cert/certificate.json --to slack,jira,linear (targets and tokens from .exhumo/config.yml notify:, dry run unless --send).`] },
  vscode: { dir: "out", name: "VS Code", steps: () => ["Install the Exhumo extension (editors/vscode): it reads .exhumo/ in the workspace; incidents ingested here show with their replay command."] },
  quarantine: { dir: "in", name: "the quarantine lane (Trunk, BuildPulse, Datadog, Buildkite, GitLab, a list or JUnit history)", steps: (o) => quarantineSteps(o) },
  mcp: { dir: "out", name: "MCP clients", steps: () => ["Add the server: command exhumo, args [mcp]. Tools include atlas_lookup, hunt_start, replay, verify_fix, certify_fix."] },
};

export function connectText(system, o = {}) {
  const s = SYSTEMS[system];
  if (!s) return `unknown system ${system}. Inputs: ${Object.entries(SYSTEMS).filter(([, v]) => v.dir.includes("in")).map(([k]) => k).join(", ")}\nOutputs: ${Object.entries(SYSTEMS).filter(([, v]) => v.dir.includes("out")).map(([k]) => k).join(", ")}`;
  const steps = s.steps(o);
  // a sequence: numbered because the order matters
  return [`Connect ${s.name} (${s.dir === "in" ? "signals in" : s.dir === "out" ? "results out" : "both ways"}): ${steps.length} step${steps.length > 1 ? "s" : ""}`, "", ...steps.map((x, i) => `${i + 1}. ${x}`), ""].join("\n");
}
