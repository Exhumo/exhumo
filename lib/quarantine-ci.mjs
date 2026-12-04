// The quarantine lane in CI: what `exhumo connect quarantine` writes (or prints with --print). A scheduled job (and,
// optionally, one after each CI run) that restores the lane's state (the seeds already tried), syncs the flake tool's
// quarantine list, runs the day's budget, posts the result cards and saves the state again.
import { SOURCE_ENV } from "./quarantine-sources.mjs";

const SYNC = {
  trunk: "npx -y exhumo quarantine sync --source trunk",
  buildpulse: "npx -y exhumo quarantine sync --source buildpulse --repository ${REPO}",
  datadog: "npx -y exhumo quarantine sync --source datadog --site ${DD_SITE:-datadoghq.com}",
  buildkite: "npx -y exhumo quarantine sync --source buildkite --org ${BUILDKITE_ORG} --suite ${BUILDKITE_SUITE}",
  gitlab: "npx -y exhumo quarantine sync --source gitlab --base $CI_SERVER_URL --project $CI_PROJECT_ID --pipeline latest --ref $CI_DEFAULT_BRANCH",
  list: "npx -y exhumo quarantine sync --from flaky-tests.txt",
  junit: "npx -y exhumo quarantine sync --from junit-history/",
};

/** GitHub Actions workflow. source: a SOURCES name; budget: seeds per run; cron: when. */
export function githubQuarantineWorkflow({ source = "trunk", budget = 150, cron = "17 3 * * *", workflows = ["CI"], minutes = 35 } = {}) {
  const secrets = (SOURCE_ENV[source] || []).filter((k) => k !== "GITLAB_TOKEN");
  const envBlock = (names, ind) => names.length ? `${ind}env:\n${names.map((k) => `${ind}  ${k}: \${{ secrets.${k} }}`).join("\n")}\n` : "";
  const junitStep = source === "junit" ? `      - name: JUnit reports of the last 20 CI runs (the flake history)
        env:
          GH_TOKEN: \${{ github.token }}
        run: |
          mkdir -p junit-history
          for id in $(gh run list --workflow ${JSON.stringify(workflows[0])} --status completed -L 20 --json databaseId -q '.[].databaseId'); do
            gh run download "$id" -D "junit-history/$id" -p '*junit*' 2>/dev/null || true
          done
` : "";
  return `# Written by \`exhumo connect quarantine\`: the quarantine lane. Every day (and after each CI run, if you keep the
# workflow_run trigger) each quarantined test gets a share of the seed budget in the deterministic engine; the seeds
# already tried are kept in the Actions cache, so the budget adds up across runs and rare flakes are caught over days.
# A capture is posted as an issue (or a PR comment after a PR's CI run) with its replay command. Edit freely.
name: Exhumo quarantine lane
on:
  schedule:
    - cron: "${cron}"
  workflow_dispatch: {}
  workflow_run:
    workflows: [${workflows.map((w) => JSON.stringify(w)).join(", ")}]
    types: [completed]
permissions:
  contents: read
  issues: write
  pull-requests: write
  actions: read
concurrency:
  group: exhumo-quarantine
  cancel-in-progress: false
jobs:
  quarantine:
    # after a CI run, only for code of this repository (a fork's PR never runs here with the secrets)
    if: github.event_name != 'workflow_run' || github.event.workflow_run.head_repository.full_name == github.repository
    runs-on: ubuntu-latest
    timeout-minutes: ${minutes + 10}
    steps:
      - uses: actions/checkout@v4
        with:
          ref: \${{ github.event.workflow_run.head_sha || github.sha }}
      - uses: actions/setup-go@v5
        with:
          go-version-file: go.mod
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - name: the lane's memory (seeds already tried, captures)
        uses: actions/cache/restore@v4
        with:
          path: .exhumo/quarantine
          key: exhumo-quarantine-\${{ github.run_id }}
          restore-keys: exhumo-quarantine-
${junitStep}      - name: sync the quarantine list
${envBlock(secrets, "        ")}        run: ${SYNC[source] || SYNC.trunk}${source === "buildpulse" ? "\n        # REPO: owner/repo as BuildPulse names it" : ""}
      - name: run today's budget
        env:
          GITHUB_TOKEN: \${{ github.token }}
          SLACK_WEBHOOK_URL: \${{ secrets.SLACK_WEBHOOK_URL }}
          PR: \${{ github.event.workflow_run.pull_requests[0].number }}
        run: npx -y exhumo quarantine run --budget ${budget} --max-minutes ${minutes} -j 2 --send \${PR:+--pr $PR}
      - name: summary
        if: always()
        run: npx -y exhumo quarantine status --markdown >> "$GITHUB_STEP_SUMMARY"
      - uses: actions/cache/save@v4
        if: always()
        with:
          path: .exhumo/quarantine
          key: exhumo-quarantine-\${{ github.run_id }}
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: exhumo-quarantine
          path: .exhumo/
          retention-days: 14
`;
}

/** GitLab CI job (included from .gitlab-ci.yml). The cache keeps the lane's state between pipelines. */
export function gitlabQuarantineJob({ source = "gitlab", budget = 150, minutes = 35 } = {}) {
  return `# Written by \`exhumo connect quarantine\`: the quarantine lane (see .github/... on GitHub). Run it from a pipeline
# schedule (CI/CD > Schedules) or on the default branch. Variables: GITLAB_TOKEN (masked, scope api: MR notes, issues,
# reading test reports)${(SOURCE_ENV[source] || []).filter((k) => k !== "GITLAB_TOKEN").map((k) => `, ${k}`).join("")}.
exhumo-quarantine:
  stage: .post
  image: node:24
  timeout: ${minutes + 10}m
  rules:
    - if: $CI_PIPELINE_SOURCE == "schedule"
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
  cache:
    key: exhumo-quarantine
    paths: [.exhumo/quarantine/]
    when: always
  before_script:
    - curl -sSfL https://go.dev/dl/go1.24.7.linux-amd64.tar.gz | tar -C /usr/local -xz && export PATH=/usr/local/go/bin:$PATH
  script:
    - ${SYNC[source] || SYNC.gitlab}
    - npx -y exhumo quarantine run --budget ${budget} --max-minutes ${minutes} -j 2 --send
    - npx -y exhumo quarantine status
  artifacts:
    when: always
    paths: [.exhumo/]
    expire_in: 14 days
`;
}

/** The --print steps for `exhumo connect quarantine`. */
export function quarantineSteps(o = {}) {
  const source = o.source || "trunk"; const env = SOURCE_ENV[source] || [];
  return [
    `Try it locally first: exhumo quarantine sync ${source === "list" ? "--from flaky-tests.txt" : `--source ${source}`} && exhumo quarantine run --budget 20 && exhumo quarantine status. The list: --source ${source} reads ${({ trunk: "Trunk's quarantined tests", buildpulse: "BuildPulse's quarantined tests", datadog: "Datadog Test Optimization's quarantined tests", buildkite: "Buildkite Test Engine's muted tests", gitlab: "GitLab's test failure history (failed on the default branch in the last 14 days)", list: "flaky-tests.txt (one test per line)", junit: "JUnit reports of past CI runs" })[source] || source}.${env.length ? ` Add ${env.join(" and ")} as CI secret${env.length > 1 ? "s" : ""}.` : ""}`,
    `GitHub Actions: .github/workflows/exhumo-quarantine.yml\n\n${githubQuarantineWorkflow({ source, budget: o.budget || 150 })}`,
    `GitLab CI: .gitlab/exhumo-quarantine.gitlab-ci.yml, included from .gitlab-ci.yml\n\n${gitlabQuarantineJob({ source: o.source || "gitlab", budget: o.budget || 150 })}`,
  ];
}

/** `exhumo connect quarantine` (lib/integrations/setup.mjs connect() runs it): writes the CI job, names the secrets. */
export const quarantineSetup = { label: "the quarantine lane (scheduled CI job)", outputs: [], async run(ctx) {
  const { det, o } = ctx; const source = o.source || "trunk"; const budget = +o.budget || 150;
  const ci = o.ci === "gitlab" || o.ci === "gitlab-ci" ? "gitlab-ci" : o.ci === "github" || o.ci === "github-actions" ? "github-actions" : det.ci === "gitlab-ci" ? "gitlab-ci" : "github-actions";
  if (ci === "gitlab-ci") {
    ctx.file(".gitlab/exhumo-quarantine.gitlab-ci.yml", gitlabQuarantineJob({ source: o.source || "gitlab", budget }));
    ctx.next.push("Add to the include: list of .gitlab-ci.yml:   - local: .gitlab/exhumo-quarantine.gitlab-ci.yml   then CI/CD > Schedules > New schedule (daily).");
  } else {
    ctx.file(".github/workflows/exhumo-quarantine.yml", githubQuarantineWorkflow({ source, budget, workflows: det.workflows.length ? det.workflows.map((w) => w.name) : ["CI"] }), { why: `daily, and after ${det.workflows.length ? det.workflows.map((w) => `"${w.name}"`).join(", ") : `"CI"`}` });
  }
  const env = (SOURCE_ENV[source] || []).filter((k) => !(ci === "gitlab-ci" && k === "GITLAB_TOKEN"));
  if (env.length) ctx.next.push(`Add ${env.join(" and ")} as CI secret${env.length > 1 ? "s" : ""} (the ${source} API token${env.length > 1 ? "s" : ""}, read-only).`);
  ctx.next.push(`Commit the workflow. Each run gives the quarantined tests ${budget} seeds; the seeds already tried are kept in the CI cache, so no seed is run twice. Try it here first: exhumo quarantine sync ${source === "list" ? "--from flaky-tests.txt" : `--source ${source}`} && exhumo quarantine run --budget 20`);
} };
