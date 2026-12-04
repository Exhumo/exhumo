// CI connectors: a test report produced by the CI job itself (JUnit XML from any runner, or `go test -json`), plus
// the CI system's own environment variables for repo, commit, branch and job URL. One failed test = one incident.
// Nothing here needs a token: the job that ran the tests already has the report.
//   GitHub Actions, GitLab CI, Jenkins, CircleCI, Buildkite: `exhumo ingest <report> ` as a step after the tests.
import { parseXml, walk } from "../xml.mjs";
import { makeIncident, evidence, iso } from "../incident.mjs";

/** CI context from the environment of the job (or a recorded copy of it, for tests). */
export function ciContext(env = process.env, system = detectCi(env)) {
  const e = (k) => env[k] || undefined;
  const strip = (u) => u?.replace(/\.git$/, "").replace(/^git@([^:]+):/, "https://$1/");
  switch (system) {
    case "github-actions": { const url = e("GITHUB_REPOSITORY") && `${e("GITHUB_SERVER_URL") || "https://github.com"}/${e("GITHUB_REPOSITORY")}`;
      return { system, repo: { url, name: e("GITHUB_REPOSITORY"), commit: e("GITHUB_SHA"), branch: e("GITHUB_HEAD_REF") || e("GITHUB_REF_NAME"), ref: e("GITHUB_REF") }, job: { id: e("GITHUB_RUN_ID") && `${e("GITHUB_RUN_ID")}.${e("GITHUB_RUN_ATTEMPT") || 1}`, url: url && e("GITHUB_RUN_ID") && `${url}/actions/runs/${e("GITHUB_RUN_ID")}`, name: e("GITHUB_JOB") } }; }
    case "gitlab-ci":
      return { system, repo: { url: e("CI_PROJECT_URL"), name: e("CI_PROJECT_PATH"), commit: e("CI_COMMIT_SHA"), branch: e("CI_COMMIT_REF_NAME"), ref: e("CI_MERGE_REQUEST_IID") && `!${e("CI_MERGE_REQUEST_IID")}` }, job: { id: e("CI_JOB_ID"), url: e("CI_JOB_URL"), name: e("CI_JOB_NAME") } };
    case "jenkins":
      return { system, repo: { url: strip(e("GIT_URL")), name: strip(e("GIT_URL"))?.split("/").slice(-2).join("/"), commit: e("GIT_COMMIT"), branch: e("BRANCH_NAME") || e("GIT_BRANCH")?.replace(/^origin\//, ""), ref: e("CHANGE_ID") && `PR-${e("CHANGE_ID")}` }, job: { id: e("BUILD_TAG") || (e("JOB_NAME") && `${e("JOB_NAME")}#${e("BUILD_NUMBER")}`), url: e("BUILD_URL"), name: e("JOB_NAME") } };
    case "circleci":
      return { system, repo: { url: strip(e("CIRCLE_REPOSITORY_URL")), name: e("CIRCLE_PROJECT_USERNAME") && `${e("CIRCLE_PROJECT_USERNAME")}/${e("CIRCLE_PROJECT_REPONAME")}`, commit: e("CIRCLE_SHA1"), branch: e("CIRCLE_BRANCH"), ref: e("CIRCLE_PULL_REQUEST") }, job: { id: e("CIRCLE_WORKFLOW_JOB_ID") || e("CIRCLE_BUILD_NUM"), url: e("CIRCLE_BUILD_URL"), name: e("CIRCLE_JOB") } };
    case "buildkite":
      return { system, repo: { url: strip(e("BUILDKITE_REPO")), name: e("BUILDKITE_PIPELINE_SLUG") && `${e("BUILDKITE_ORGANIZATION_SLUG")}/${e("BUILDKITE_PIPELINE_SLUG")}`, commit: e("BUILDKITE_COMMIT"), branch: e("BUILDKITE_BRANCH"), ref: e("BUILDKITE_PULL_REQUEST") !== "false" ? e("BUILDKITE_PULL_REQUEST") : undefined }, job: { id: e("BUILDKITE_JOB_ID"), url: e("BUILDKITE_BUILD_URL") && e("BUILDKITE_JOB_ID") ? `${e("BUILDKITE_BUILD_URL")}#${e("BUILDKITE_JOB_ID")}` : e("BUILDKITE_BUILD_URL"), name: e("BUILDKITE_LABEL") } };
    default: return { system: null, repo: {}, job: {} };
  }
}
export function detectCi(env = process.env) {
  if (env.GITHUB_ACTIONS === "true") return "github-actions";
  if (env.GITLAB_CI === "true") return "gitlab-ci";
  if (env.BUILDKITE === "true") return "buildkite";
  if (env.CIRCLECI === "true") return "circleci";
  if (env.JENKINS_URL || env.JENKINS_HOME) return "jenkins";
  return null;
}

/** "pkg.(*T).m(0x1, {0x2, 0x3})" -> "pkg.(*T).m": drop the trailing argument list only */
function stripArgs(l) { let d = 0; for (let i = l.length - 1; i >= 0; i--) { if (l[i] === ")") d++; else if (l[i] === "(") { d--; if (d === 0) return l.slice(0, i); } } return l; }

/** Go panic / fatal error text inside a test's output -> the stack the atlas reads. */
export function stackFromOutput(out) {
  const i = out.search(/^(panic: |fatal error: |WARNING: DATA RACE|goleak: )/m);
  if (i < 0) return null;
  const raw = out.slice(i, i + 64 * 1024);
  const message = raw.split("\n")[0].trim();
  const frames = [];
  const L = raw.split("\n");
  for (let k = 0; k < L.length - 1 && frames.length < 40; k++) {
    const m = L[k + 1].match(/^\t(\S+):(\d+)/);
    if (m && !/^\s/.test(L[k]) && !L[k].startsWith("created by ") && /\)$/.test(L[k].trim())) frames.push({ fn: stripArgs(L[k].trim()), file: m[1], line: +m[2] });
  }
  return { lang: "go", message, frames, raw };
}

/** JUnit XML (gotestsum, go-junit-report, Jest, pytest, Maven Surefire, ...) -> failed test cases. */
export function parseJUnit(xml) {
  const root = parseXml(xml);
  const cases = [];
  for (const el of walk(root)) {
    if (el.name !== "testsuite") continue;
    const suiteTs = el.attrs.timestamp;
    for (const tc of el.children.filter((c) => c.name === "testcase")) {
      const f = tc.children.find((c) => c.name === "failure" || c.name === "error");
      const sysout = tc.children.filter((c) => c.name === "system-out" || c.name === "system-err").map((c) => c.text).join("\n");
      cases.push({ suite: el.attrs.name, classname: tc.attrs.classname, name: tc.attrs.name, file: tc.attrs.file, time: +tc.attrs.time || 0, timestamp: suiteTs,
        failed: !!f, skipped: tc.children.some((c) => c.name === "skipped"), message: f?.attrs.message || f?.attrs.type || "", output: [f?.text || "", sysout].filter(Boolean).join("\n") });
    }
  }
  return cases;
}

/** `go test -json` stream -> per-test results (subtests fold into the top-level test), with each test's output. */
export function parseGoTestJson(text) {
  const tests = new Map();
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (!e.Test || !e.Package) continue;
    const top = e.Test.split("/")[0];
    const k = `${e.Package}\0${top}`;
    const t = tests.get(k) || { pkg: e.Package, name: top, output: "", failed: false, passed: false, time: 0, first: e.Time, last: e.Time, runs: 0 };
    if (e.Action === "output") t.output += e.Output;
    if (e.Test === top && (e.Action === "fail" || e.Action === "pass")) { t.runs++; if (e.Action === "fail") { t.failed = true; t.failures = (t.failures || 0) + 1; } else t.passed = true; t.time += (e.Elapsed || 0) * 1000; }
    t.last = e.Time || t.last;
    tests.set(k, t);
  }
  return [...tests.values()];
}

const goPkgOf = (c) => (c.classname && c.classname !== c.name ? c.classname : c.suite);
const isGoTest = (n) => /^(Test|Example|Fuzz)\w*/.test(n || "");

function testIncident(ctx, t, ev, fallbackSystem) {
  const system = ctx.system || fallbackSystem;
  const id = t.pkg ? `${t.pkg}/${t.name}` : t.name;
  const stack = stackFromOutput(t.output || "");
  return makeIncident({
    source: { system, kind: "test-failure", id: `${ctx.repo.name || ctx.repo.url || "local"}@${ctx.repo.commit || "?"}:${id}`, url: ctx.job.url },
    title: `${t.name} failed${t.pkg ? ` in ${t.pkg}` : ""}${stack ? `: ${stack.message}` : t.message ? `: ${t.message.split("\n")[0].slice(0, 160)}` : ""}`,
    severity: "error",
    repo: ctx.repo,
    test: { id, pkg: t.pkg, name: t.name, file: t.file, runs: t.runs, failures: t.failures, durationMs: Math.round(t.time) || undefined, lang: isGoTest(t.name) && t.pkg?.includes("/") ? "go" : undefined },
    ...(stack ? { stack } : {}),
    timestamps: { occurred: iso(t.last || t.timestamp) || undefined },
    evidence: [ev, ...(t.output ? [evidence("test-output", `${id}.txt`, t.output)] : [])],
    links: ctx.job.url ? [{ label: `CI job${ctx.job.name ? ` ${ctx.job.name}` : ""}`, url: ctx.job.url }] : [],
    tags: { ci: system, ...(ctx.job.id ? { job: String(ctx.job.id) } : {}) },
  });
}

/** A JUnit report -> one incident per failed test case. */
export function fromJUnit(xml, { env = process.env, system, name = "report.xml" } = {}) {
  const ctx = ciContext(env, system || detectCi(env));
  const ev = evidence("junit", name, xml);
  const failed = parseJUnit(xml).filter((c) => c.failed);
  // gotestsum writes subtests as their own testcases ("TestX/sub"): keep the top-level one, fold the outputs
  const byTop = new Map();
  for (const c of failed) {
    const top = c.name.split("/")[0]; const k = `${goPkgOf(c)}\0${top}`;
    const t = byTop.get(k) || { pkg: goPkgOf(c), name: top, file: c.file, time: 0, output: "", message: c.message, timestamp: c.timestamp, runs: 1, failures: 1 };
    t.time += c.time * 1000; t.output += c.output + "\n"; if (!t.message) t.message = c.message;
    byTop.set(k, t);
  }
  return [...byTop.values()].map((t) => testIncident(ctx, t, ev, "junit"));
}

/** `go test -json` output -> one incident per failed top-level test. A test that both failed and passed (with -count) is flaky. */
export function fromGoTestJson(text, { env = process.env, system, name = "go-test.json" } = {}) {
  const ctx = ciContext(env, system || detectCi(env));
  const ev = evidence("go-test-json", name, text);
  return parseGoTestJson(text).filter((t) => t.failed).map((t) => {
    const inc = testIncident(ctx, t, ev, "go-test-json");
    if (t.passed) inc.tags.flaky = "passed and failed in the same run";
    return inc;
  });
}

/** CI snippets printed by `exhumo connect <ci>`: run after the tests, even when they fail. */
export const CI_SNIPPETS = {
  "github-actions": `      # exhumo connect github writes the whole workflow (.github/workflows/exhumo.yml); by hand, a step after the tests:
      - name: Exhumo
        if: failure()
        uses: OWNER/exhumo/action@v0    # hunts the failing packages, replays, comments on the PR
        with: { packages: ./..., seeds: 1..20 }`,
  "gitlab-ci": `test:
  script:
    - go install gotest.tools/gotestsum@latest
    - gotestsum --junitfile report.xml --jsonfile go-test.json -- ./...
  after_script:
    - '[ "$CI_JOB_STATUS" = failed ] && npx -y exhumo ingest go-test.json --repro'
  artifacts:
    when: always
    reports: { junit: report.xml }
    paths: [go-test.json, .exhumo/]`,
  jenkins: `post {
  always  { junit testResults: 'report.xml', allowEmptyResults: true }
  failure { sh 'npx -y exhumo ingest go-test.json --repro'
            archiveArtifacts artifacts: '.exhumo/**', allowEmptyArchive: true }
}`,
  circleci: `      - run: mkdir -p test-results && go tool gotestsum --junitfile=test-results/junit.xml --jsonfile=go-test.json -- ./...
      - run: { name: Exhumo, when: on_fail, command: npx -y exhumo ingest go-test.json --repro }
      - store_test_results: { path: test-results }
      - store_artifacts: { path: .exhumo }`,
  buildkite: `steps:
  - label: test
    command: gotestsum --junitfile junit.xml --jsonfile go-test.json -- ./...
    artifact_paths: [junit.xml, go-test.json]
  - wait: { continue_on_failure: true }
  - label: exhumo
    command: buildkite-agent artifact download go-test.json . && npx -y exhumo ingest go-test.json --repro
    artifact_paths: ".exhumo/**/*"`,
};
