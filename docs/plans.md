# Plans: Free, Team, Business

**The open-source build has no plans and no licence check.** Without a licence, `exhumo plan` says "Open source":
every feature on this page is included and nothing is gated, on any repository. It trusts no licence signing key,
so no licence changes anything. The plan model below is kept in the code for a possible hosted offering later; it
applies only with `EXHUMO_EDITION=hosted` (which the tests use), and the prices are not an offer.

`exhumo plan` shows the plan in force and what the next one adds. There is no billing in the CLI: a plan is a signed
licence (`exhumo plan --activate <licence>`, or `EXHUMO_LICENSE` in CI), checked offline. Without one, the plan is Free.

**Never limited, on any plan:** the engine on your own machines and CI. `hunt`, `replay`, `explain`, `verify-fix`,
`flaky`, `record`, `gallery`, `atlas lookup`, the MCP server, `exhumo ui`. Your code never leaves your machine.

| | Free | Team | Business |
|---|---|---|---|
| Price | $0 | $99 per org per month | $499 per org per month |
| For | individuals, open-source projects | a team that shares flaky-test triage | an engineering org with policies |
| Engine, local and in CI | unlimited | unlimited | unlimited |
| PR / MR comments, check runs, commit status | yes | yes | yes |
| Slack, Teams | yes | yes | yes |
| Jira, Linear, PagerDuty, signed webhook | previews | yes | yes |
| Dashboard history | 14 days | 90 days | 13 months |
| Share links (`exhumo share`, docs/share.md) | public, 30 days, 32 MiB | + private, 1 year, 512 MiB | as Team |
| Public Crash Atlas | yes | yes | yes |
| Private team atlas | | yes | yes |
| Proven-fix certificates (docs/certificates.md) | public repos, 60 + 200 seeds, 95% | public and private, 2000 + 5000 seeds, 95 / 99 / 99.9% | as Team |
| Certificate history (audit log), merge policy (`check-cert --policy`) | | | yes |
| Quarantine lane (`exhumo quarantine`, docs/quarantine.md) | 1 repository, 150 seeds a day | 25 repositories, 3,000 seeds a day | unlimited repositories, 20,000 seeds a day |
| Hosted search (when it opens) | 300 seed-minutes a month | 5,000 | 25,000 |
| Org policies (e.g. no merge of a flake fix without a proof; planned) | | | yes |
| SSO (SAML, OIDC), audit log (hosted dashboard) | | | yes |
| Self-hosted, air-gapped | | | on request |

## How a limit shows

A limit never breaks a command and never hides a result:

- **Trackers on Free.** `exhumo connect jira` works; `exhumo ingest` and `exhumo notify` build the exact Jira request
  and keep it as a preview (`.exhumo/incidents/<id>/notify/jira.json`). It is marked as a preview and not sent.
- **History.** The dashboard shows the plan's window. Older incidents stay on disk, untouched, and the page says how
  many there are and which plan shows them.
- **Quarantine lane.** Past the day's seed budget, `exhumo quarantine run` runs what is left of it and says so; the
  seeds it did not run are not skipped, they are the next ones handed out tomorrow. On a second repository on Free it
  plans the run (which test, which schedule, which seeds) and shows it, runs nothing, exits 0. The bundled demo and
  a directory without a git remote never take the Free slot; `exhumo quarantine release <repo>` frees it.
- **Certificates.** The certificate and its verdict are the same on every plan. On Free, a public repository or a
  local directory (no git remote) also gets `comment.md` and `badge.svg`; on a private repository, or one whose
  visibility Exhumo cannot tell, the certificate and `summary.md` are saved locally and the PR comment and badge need
  Team. If the repository is public and Exhumo cannot tell, set `repo: { visibility: public }` in
  `.exhumo/config.yml` (or pass `--visibility public`).

## Why this line

- The first "wow" (a flaky test replayed bit for bit, then a fix proven) must be free and unlimited: it runs on the
  user's own machine, costs nothing to serve, and is what people show each other.
- What a team pays for is what a team shares: the tracker where work is assigned, the trend a lead reports on, the
  atlas of the team's own bugs, a certificate an auditor or a customer can check. None of it is needed to be
  convinced; all of it is needed to make it a team habit.
- Open-source projects get everything public, certificates included: a certificate on a public pull request is
  the product explaining itself.
