# The quarantine lane (`exhumo quarantine`, opt-in)

Flake tools already know which tests are flaky. The lane reads their quarantine list and, on every CI run or on a
schedule, gives each listed test a share of a seed budget inside the deterministic engine. Seeds already given are
remembered, so the budget adds up across runs: a rare flake is searched over days instead of in one hunt.

    exhumo quarantine sync --source trunk            # or buildpulse | datadog | buildkite | gitlab
    exhumo quarantine sync --from flaky-tests.txt    # a plain list: ./pkg TestX, tests/test_a.py::test_b, test/x.test.js
    exhumo quarantine sync --from junit-history/     # JUnit / go test -json of past CI runs: failed in some, passed in others
    exhumo quarantine run --budget 150 [-j 2] [--max-minutes 30] [--send] [--pr N]
    exhumo quarantine status [--markdown | --json | --format agent]
    exhumo connect quarantine [--ci github|gitlab] [--source trunk]   # the scheduled CI job

## Sources

| source | request (tokens from the environment, read-only) |
|---|---|
| Trunk | `GET https://api.trunk.io/v2/tests?quarantineState=quarantined`, cursor pages, `TRUNK_API_TOKEN` (the v1 `list-quarantined-tests` payload is parsed too) |
| BuildPulse | `GET https://platform.buildpulse.io/api/v1/flaky/tests?repository=OWNER/REPO`, `BUILDPULSE_API_TOKEN` |
| Datadog Test Optimization | `POST https://api.<site>/api/v2/test/flaky-test-management/tests`, query `flaky_test_state:quarantined`, `DD_API_KEY` + `DD_APP_KEY` |
| Buildkite Test Engine | `GET .../analytics/organizations/ORG/suites/SUITE/tests/muted` (`--all-flaky`: `?labels=flaky`), `BUILDKITE_API_TOKEN` |
| GitLab | the newest default-branch pipeline's `test_report`: tests with `recent_failures` (failed on the default branch in the last 14 days), `GITLAB_TOKEN` |
| list, junit | a file in the repo, or JUnit reports of past runs (GitHub has no flaky-test API: the GitHub job downloads past JUnit artifacts with `gh run download`) |

`--all-flaky` adds flaky tests that are not quarantined. `--request` prints the request without sending it. The tests (in the
source repository) parse recorded payloads; no test calls a live API. Go tests are mapped to a package of
the checkout through its `go.mod` files (multi-module repos too); a name that matches no test is detected by one probe
run per build and set aside instead of burning budget.

## What a run does

- **Seeds.** Per test and schedule, seeds 1, 2, 3, ... in order, never twice (`.exhumo/quarantine/state.json`). A
  planned seed with no result (engine killed, wall-clock limit) is handed out first next time; lost twice, it is dropped
  and counted. The state is saved after every hunt.
- **Schedules rotate:** `default` (exhumo-clock-1, chaos 0.05: the published hashes), `explore`, `explore` + `--pp
  p=0.1,qmax=5000,jump=4`. A test's share goes to its schedules with the fewest seeds, at least 4 seeds per hunt.
  Python / Node.js tests use the default schedule only.
- **Budget:** the tests with the fewest seeds first; a caught test stops taking budget.
- **A capture** (a failing seed) is replayed with `--expect` (same hash twice), explained (`exhumo explain`, on
  exhumo-clock-1 seeds only), shared as a capsule (`exhumo share`; not for `--pp` seeds yet) and stored as an incident
  (source `quarantine`): the same result card as everywhere else (PR comment after a PR's CI run, else an issue; Slack,
  Teams; the dashboard section "Caught from quarantine").
- **A fix:** when a caught test's build changes, the lane runs its captured seeds on the new build; if they pass it runs
  `exhumo certify` (old image vs new). A rare flake (1 failing seed in hundreds) usually ends "passes, not proven":
  a 95% bound needs thousands of passing runs, and the lane says so instead of claiming a fix.
- Exit 0, or 2 when seeds were planned and none could run (a CI job must not pass silently).

## Plans

Notices, never errors (docs/plans.md): Free covers 1 repository and 150 seeds a day, Team 25 repositories and 3,000 a
day, Business unlimited and 20,000. Past the day's budget a run uses what is left and says so; on a second repository
on Free it shows the planned seeds and runs nothing (`exhumo quarantine release <repo>` moves the slot; the demo and
directories without a git remote are not counted). The repository count is kept per machine (`~/.exhumo`), so on
fresh CI machines it is a notice by honour, not an enforcement.

## Measurement (2026-12-03)

Capture rate vs budget, replaying the lane's own allocator (lib/quarantine-sim.mjs) over measured per-seed outcomes;
"expected" is exact over seed orders (hypergeometric), the bracket is what the lane's seed order 1, 2, 3 gives.
The measurement scripts are in the source repository.

**Real CI flakes** (13 from the pre-registered study; 11 hunted, default schedule only, 100 seeds each, 600 for
kubernetes #144471; 2 never ran under the engine). Capture = a seed failing with the issue's symptom.

| seeds/day/test | 1 day | 3 days | 7 days | 14 days |
|---|---|---|---|---|
| 5 | 1.1 (8%) | 2.1 (16%) | 2.8 (22%) | 3.0 (23%) |
| 10 | 1.7 (13%) | 2.7 (21%) | 3.0 (23%) | 3.0 (23%) |
| 25 | 2.6 (20%) | 3.0 (23%) | 3.0 (23%) | 3.0 (23%) |
| 50 | 2.9 (23%) | 3.0 (23%) | 3.0 (23%) | 3.0 (23%) |

It plateaus at the 3 the 100-seed hunt already found. The 8 others had 0 failing seeds in 100 (600) on the default
schedule; there is no explore / `--pp` data for them, so this table cannot say whether rotation catches any.

**D-scale concurrency harnesses** (18 bugs, 16 built; 3 schedules x 60-100 seeds each, oracle regex).

| seeds/day/test | 1 day | 3 days | 7 days | 14 days | 30 days |
|---|---|---|---|---|---|
| 10, rotating | 5.1 (29%) | 5.6 (31%) | 6.2 (35%) | 7.1 (40%) | 8.0 (44%) |
| 10, default only | 5.2 (29%) | 5.5 (31%) | 5.9 (33%) | 6.0 (33%) | 6.0 (33%) |

Same total budget T per test: one hunt on the default schedule catches 6.0 at T=150 and 300; the lane (rotating, T/10
a day for 10 days) 7.2 at 150 and 8.0 at 300; one hunt on the best schedule chosen in hindsight 8.0 at both. The two
extra bugs fail only on another schedule (one 1/100 on explore, one 2/60 on explore + `--pp`, 0 on the default).

So: accumulation alone is the same search as one big hunt of the same size (same seeds); it wins only by being
bigger than one CI job can afford. Rotation wins when the schedule that finds a bug is not known in advance, and
costs about a third of the budget when it is. 8 of 16 harnesses and 8 of 11 CI flakes are not caught at any budget
measured: more budget, without a new schedule, does not reach them.
