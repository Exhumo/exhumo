# Exhumo plug & play: plan

Goal: Exhumo connects to what a team already runs. Failure signals come in, proofs go out, and nobody writes glue
code. Every input becomes an **Incident** (`exhumo.incident/1`, see `lib/integrations/incident.mjs`). Every result climbs one proof
ladder: pending, reproduced, explained, fixed and proven. Every output is a formatter that turns one report into the
exact HTTP request the target expects. Nothing is sent until `dry_run: false` in `.exhumo/config.yml` **and** `--send`
is passed.

```
CI report / webhook / trace / log
  -> normalizer (lib/in/*)            -> Incident JSON, evidence hashed, secrets masked
  -> store (.exhumo/incidents/<id>/)  -> dedupe by source id, events.jsonl
  -> Crash Atlas lookup               -> known family | related | new
  -> job plan (lib/job.mjs)           -> replay-known | flaky-hunt | trace-hunt | postmortem | triage
  -> run (when it can run here)       -> proof status
  -> notify plan (lib/out/format.mjs) -> Slack, Teams, Jira, Linear, PagerDuty, GitHub, GitLab, webhook (dry run)
  -> dashboard (lib/dashboard-*.mjs)  -> local, read-only, 127.0.0.1 + token
```

## One command per system

```sh
exhumo connect                      # what this repo is, what is connected, the next command
exhumo connect github               # .github/workflows/exhumo.yml + .exhumo/config.yml: PR comment + check run
exhumo connect gitlab               # .gitlab/exhumo.gitlab-ci.yml + one include line: MR note + commit status
exhumo connect slack                # paste the incoming-webhook URL (read hidden); teams works the same way
exhumo connect jira --site https://acme.atlassian.net --project PLAT --email bot@acme.example
exhumo connect linear --team <team id>
exhumo connect webhook --url https://hooks.example.com/exhumo
exhumo connect sentry --print       # inputs that need a hosted receiver: the manual steps
```

- **Detection.** The CI system comes from the CI's own environment when the command runs inside it, else from the
  files the repo carries (`.github/workflows/`, `.gitlab-ci.yml`, `.circleci/`, `.buildkite/`, `Jenkinsfile`), else
  from the git remote. The GitHub workflow follows the repo's own test workflows by name (`workflow_run`).
- **No secret in the repo, ever.** `.exhumo/config.yml` names environment variables only. In CI they are the CI's
  secrets (GitHub Actions needs none: the job's own token posts the comment and the check run). On a laptop,
  `exhumo connect` stores them in `~/.exhumo/credentials.json` (`$EXHUMO_HOME`, mode 600) and refuses a path inside
  the repository. `.exhumo/.gitignore` keeps work dirs and incidents out of git. The environment always wins.
- **Tokens.** OAuth device authorization (RFC 8628) for GitHub and GitLab when an OAuth app's client id is set
  (`EXHUMO_GITHUB_CLIENT_ID`, `EXHUMO_GITLAB_CLIENT_ID`: none is registered yet), else a pasted token, read from the
  terminal without echo or from a pipe, never from an argument.
- **Defaults.** Without a config file nothing is targeted (0.3 planned Slack and Jira against placeholders).
  `exhumo connect <output>` sets `dry_run: false`; a request still leaves only with `--send` (the CI templates pass it).
- **Plans.** Outputs a plan does not include (Jira, Linear, PagerDuty, webhook on Free) are still built and kept as
  previews, marked as such, and never sent. See [plans.md](plans.md).

## Connector matrix

Contract tests (in the source repository) send every output through `notify`'s `send()` to a fake vendor that checks
the request against a recorded contract and answers with a response recorded
from the vendor's documentation. `globalThis.fetch` throws for the whole file: no live call.

| System | Direction | Setup | Mechanism | Tests |
|---|---|---|---|---|
| GitHub Actions | in + out | `exhumo connect github`: 1 command, no secret | workflow_run after the test workflow; PR comment + check run | CI env; comment, issue, check-run contracts |
| GitLab CI | in + out | `exhumo connect gitlab`: 1 command + 1 CI variable | `.post` job on MR pipelines; MR note + commit status | CI env; note, issue, status contracts |
| local `go test` | in | none | `exhumo flaky -- go test ./...`; hunts show in the dashboard | e2e, dashboard model |
| CI log, file or URL | in | none | `exhumo ingest <file|url|->` (JUnit, `go test -json`, logs) | fixtures; URL read from a local server |
| Jenkins, CircleCI, Buildkite | in | `--print`: 2 steps | JUnit / json + CI env | fixtures, env |
| Sentry | in | `--print`: 3 steps | integration-platform webhook, HMAC | fixtures, signature |
| Datadog, New Relic | in | `--print`: 2 steps | webhook payload template, token header | fixtures |
| OpenTelemetry, PagerDuty, logs | in | `--print`: 1-2 steps | OTLP/JSON; webhooks v3; file / stdin | fixtures, signature |
| Slack | out | `exhumo connect slack` | incoming webhook, Block Kit | contract (limits), recorded 200 |
| Teams | out | `exhumo connect teams` | Workflows webhook, Adaptive Card 1.4 | contract, recorded 202 |
| Jira | out (Team) | `exhumo connect jira` | REST v3 create issue (ADF) | contract, recorded 201 |
| Linear | out (Team) | `exhumo connect linear` | GraphQL issueCreate | contract, recorded response |
| PagerDuty | out (Team) | `--print` | REST incident note | contract |
| Webhook | out (Team) | `exhumo connect webhook` | signed `exhumo.notification/1` | contract, HMAC of the exact body |
| Fix certificates | out | `exhumo connect certify --print` (1 Action step / 1 GitLab job) | `action/certify`, `exhumo cert-notify`: PR comment with badge + check run, MR note + commit status, Slack, Jira, Linear | `test/cert.mjs`, action run locally |
| Dashboard | out | none | `exhumo ui` > Dashboard | model, server, headless Chrome |
| VS Code, MCP | out | 1 step | existing | not re-tested here |

Every output carries the same **result card** (`lib/integrations/out/card.mjs`): headline, status, the proof ladder
(Found, Reproduced, Explained, Fixed with proof), facts, the replay command and the next step. `cardHtml()` and
`assets/ui/card.css` render it in the dashboard and any page that shows one result.

## Rollout

1. Land the patch (`patches/0001-*.patch`) behind the new commands, with no change to existing commands.
2. Ship `exhumo ingest` in CI first: it needs no token and no endpoint (GitLab, Jenkins, CircleCI, Buildkite).
3. Ship `exhumo hooks` for teams that can expose it behind their own TLS proxy. Then build the hosted receiver: it is
   the piece that makes the trackers really plug & play.
4. Hosted team dashboard: the same `buildDashboard()` over a shared store, with SSO and retention. The paid tiers
   from the pricing draft sell this.

## What plug & play still lacks

- **A hosted webhook endpoint** (`https://hooks.<service>/t/<team>/sentry`). Sentry, Datadog, New Relic and PagerDuty
  cannot reach `127.0.0.1`. Today you need your own reverse proxy or tunnel.
- **One-click app installs.** A Sentry public integration, a Slack app with OAuth instead of a pasted webhook URL, a
  Jira Connect / Forge app, a Linear OAuth app and a GitHub App all need a hosted service and a publisher account.
- **Fetching evidence on demand.** A Sentry `issue` webhook has no stack. The job should fetch the latest event (token
  scope `event:read`). Datadog and New Relic stacks depend on the monitor message template. CircleCI and Buildkite
  artifacts could be pulled by API after a webhook instead of a CI step.
- **Running hunts outside CI.** A flaky hunt needs a checkout at the failing commit plus a Go toolchain. Trace-guided
  hunts need a guest image of the service. In the receiver, only `replay-known` and `postmortem` run on their own.
- **Proof pages and bundles behind a URL.** Linear attachments and Jira links want a public proof URL. Uploading
  Jira attachments (multipart) is planned but not implemented in this prototype.
- **Published Action name.** The workflow `exhumo connect github` writes uses `OWNER/exhumo/action@v0` until the
  Action is published (`EXHUMO_ACTION_REF` overrides it); a vendored copy works today.
- **Comment upserts.** The GitHub/GitLab formatters emit the marker, and the existing Action edits in place. The
  standalone `notify` path still posts a new comment each time.
- **Not checked against live services.** The payload shapes come from public docs and the vendors' examples. No
  request was sent to any real API.
