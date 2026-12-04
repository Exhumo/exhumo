// `exhumo connect`: one command per system. It detects the repo, writes the files the system needs (CI workflow,
// .exhumo/config.yml), gets the credential the output needs (OAuth device flow or a pasted token) into this machine's
// credential file, and says in one line what happens next. Secrets never go into the repository: the config names
// environment variables only, and .exhumo/.gitignore keeps work dirs and incidents out of git.
//   exhumo connect                 detect, show what is connected and the recommended next command
//   exhumo connect <system>        set it up (github gitlab slack teams jira linear webhook; others print their steps)
//   --dry-run                      show the files it would write and the credential it would ask for; write nothing
//   --print                        the manual steps only (the 0.3 behaviour)
//   --no-login                     write the files, skip the credential (CI provides it)
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { detectRepo } from "./detect.mjs";
import { saveCredentials, credentialStatus, deviceFlow, readSecret, DEVICE, credentialsPath } from "./credentials.mjs";
import { loadConfig } from "./notify.mjs";
import { connectText, SYSTEMS } from "./connect.mjs";
import { currentPlan, allows, upsell } from "../plan.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
/** The published Action. Set at release; until then a vendored copy works: uses: ./path/to/exhumo/action */
export const ACTION_REF = process.env.EXHUMO_ACTION_REF || "OWNER/exhumo/action@v0";

// ------------------------------------------------------------------ config editing (keeps the user's other lines)
export const CONFIG_HEADER = `# .exhumo/config.yml: where Exhumo reports what it reproduced. Written by \`exhumo connect\`; edit freely.
# Secrets are never written here, only the names of environment variables. In CI they come from the CI's secrets;
# on this machine from ~/.exhumo/credentials.json (exhumo connect stores them there, outside the repository).
`;
const blockOf = (name, obj, ind = "  ") => [`${ind}${name}:`, ...Object.entries(obj).map(([k, v]) => `${ind}  ${k}: ${Array.isArray(v) ? `[${v.join(", ")}]` : v}`)];

/** Set notify.<name> (replacing its block) and top-level notify keys in a config text. Pure. */
export function setNotify(text, name, obj, top = {}) {
  let L = (text || `${CONFIG_HEADER}notify:\n  dry_run: true\n  on: [reproduced, explained, fixed-and-proven]\n`).replace(/\n*$/, "\n").split("\n"); L.pop();
  let n = L.findIndex((l) => /^notify:\s*(#.*)?$/.test(l));
  if (n < 0) { L.push("notify:"); n = L.length - 1; }
  const deep = (l) => /^ {4,}\S/.test(l);
  const end = (from) => { let i = from + 1; while (i < L.length && (deep(L[i]) || (L[i].trim() === "" && deep(L[i + 1] || "")))) i++; return i; };
  const childEnd = () => { let i = n + 1; while (i < L.length && (/^\s+\S/.test(L[i]) || /^\s*$/.test(L[i]) && i + 1 < L.length && /^\s+\S/.test(L[i + 1]))) i++; return i; };
  const at = L.slice(n + 1, childEnd()).findIndex((l) => new RegExp(`^  ${name}:`).test(l));
  const block = blockOf(name, obj);
  if (at >= 0) { const s = n + 1 + at; L.splice(s, end(s) - s, ...block); } else L.splice(childEnd(), 0, ...block);
  for (const [k, v] of Object.entries(top)) {
    const ce = childEnd(); const i = L.slice(n + 1, ce).findIndex((l) => new RegExp(`^  ${k}:`).test(l));
    if (i >= 0) L[n + 1 + i] = `  ${k}: ${v}`; else L.splice(n + 1, 0, `  ${k}: ${v}`);
  }
  return L.join("\n") + "\n";
}

const GITIGNORE = `# written by exhumo connect: keep work dirs, incidents and anything local out of git; config.yml is meant to be committed
*
!.gitignore
!config.yml
`;

// ------------------------------------------------------------------ CI files
export function githubWorkflow({ workflows = [], seeds = "1..20" } = {}) {
  const t = readFileSync(join(HERE, "..", "..", "examples", "exhumo-flaky.yml"), "utf8");
  const names = workflows.length ? workflows.map((w) => JSON.stringify(w.name)).join(", ") : '"CI"';
  return t.replace(/^# Example workflow:.*\n/, "# Written by `exhumo connect github`. Edit freely; `exhumo connect github` will not overwrite it (--force does).\n")
    .replace('workflows: ["CI"]', `workflows: [${names}]`)
    .replace(/uses: OWNER\/exhumo\/action@\S+.*$/m, `uses: ${ACTION_REF}`)
    .replace("'1..20'", `'${seeds}'`)
    .replace(/(  comment:\n(?:.*\n)*?    permissions:\n      pull-requests: write\n)/, "$1      checks: write\n")
    + `      - env:
          GH_TOKEN: \${{ github.token }}
          SHA: \${{ github.event.workflow_run.head_sha }}
        if: env.SHA != ''
        name: check run with the same result card
        run: |
          jq -n --arg sha "$SHA" --rawfile s report/summary.md '{name: "Exhumo", head_sha: $sha, status: "completed", conclusion: "neutral",
            output: {title: "Flaky tests reproduced deterministically", summary: ($s | .[0:65000])}}' |
            gh api "repos/\${{ github.repository }}/check-runs" --input -
`;
}

export const GITLAB_JOB = `# Written by \`exhumo connect gitlab\`: included from .gitlab-ci.yml. Runs after a failed test job of a merge request,
# reproduces each failed test deterministically and posts one note on the MR (GITLAB_TOKEN: a masked CI/CD variable,
# project access token, role Reporter, scope api) plus a commit status.
exhumo:
  stage: .post
  image: node:24
  when: on_failure
  needs: []
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
  script:
    - npx -y exhumo ingest go-test.json --repro --send
  artifacts:
    when: always
    paths: [.exhumo/]
`;

// ------------------------------------------------------------------ the systems connect can set up
const say = (s) => process.stderr.write(s + "\n");

async function getToken({ system, o, io, base }) {
  const clientId = (io.env || process.env)[DEVICE[system]?.(base).clientEnv];
  if (clientId && !o["paste"]) {
    const r = await deviceFlow({ system, base, clientId, fetchImpl: io.fetch, sleep: io.sleep, show: ({ user_code, verification_uri }) => io.say(`Open ${verification_uri} and enter the code ${user_code}`) });
    return r.token;
  }
  return io.secret(`Paste the token (input hidden): `);
}

export const SETUPS = {
  github: { label: "GitHub (PR comments and check runs)", outputs: ["github"], async run(ctx) {
    const { det, o, io } = ctx;
    ctx.file(".github/workflows/exhumo.yml", githubWorkflow({ workflows: det.workflows, seeds: o.seeds }), { why: det.workflows.length ? `follows ${det.workflows.map((w) => `"${w.name}"`).join(", ")}` : `follows a workflow named "CI" (rename it in the file if yours differs)` });
    ctx.notify("github", { token_env: "GITHUB_TOKEN", check_run: true });
    if (o.login) { ctx.secret("GITHUB_TOKEN", await getToken({ system: "github", o, io })); }
    ctx.next.push("Commit .github/workflows/exhumo.yml and .exhumo/: the next failed CI run on a pull request gets a comment with the failing seeds, the replay command and a check run. In Actions the token is the job's own: no secret to add.");
    if (/^OWNER\//.test(ACTION_REF)) ctx.next.push(`The Action is not published under its final name yet: replace ${ACTION_REF} in the workflow with your vendored copy (uses: ./path/to/exhumo/action).`);
  } },
  gitlab: { label: "GitLab (MR notes and commit status)", outputs: ["gitlab"], async run(ctx) {
    const { det, o, io } = ctx;
    ctx.file(".gitlab/exhumo.gitlab-ci.yml", GITLAB_JOB);
    const main = join(det.root, ".gitlab-ci.yml"); const t = existsSync(main) ? readFileSync(main, "utf8") : "";
    if (!/^include:/m.test(t)) ctx.file(".gitlab-ci.yml", `${t.replace(/\n*$/, t ? "\n\n" : "")}include:\n  - local: .gitlab/exhumo.gitlab-ci.yml\n`, { why: t ? "adds one include line" : "new file", overwrite: true });
    else ctx.next.push("Add to the include: list of .gitlab-ci.yml:   - local: .gitlab/exhumo.gitlab-ci.yml");
    const base = o.base || (det.remote?.host === "gitlab" ? `https://${det.remote.server}` : "https://gitlab.com");
    ctx.notify("gitlab", { base_url: base, token_env: "GITLAB_TOKEN", commit_status: true });
    if (o.login) ctx.secret("GITLAB_TOKEN", await getToken({ system: "gitlab", o, io, base }));
    ctx.next.push("In GitLab: Settings > CI/CD > Variables > GITLAB_TOKEN (masked): a project access token, role Reporter, scope api. Make your test job write go-test.json (gotestsum --jsonfile go-test.json).");
  } },
  slack: { label: "Slack (channel message)", outputs: ["slack"], async run(ctx) {
    ctx.notify("slack", { webhook_url_env: "SLACK_WEBHOOK_URL" });
    if (ctx.o.login) {
      ctx.io.say("Slack > your app (api.slack.com/apps, or create one) > Incoming Webhooks > Add New Webhook to Workspace > pick the channel > copy the URL.");
      const u = await ctx.io.secret("Paste the webhook URL (input hidden): ");
      if (!/^https:\/\/hooks\.slack\.com\/(services|workflows|triggers)\//.test(u)) ctx.warn("that does not look like a Slack webhook URL (https://hooks.slack.com/services/...): stored anyway");
      ctx.secret("SLACK_WEBHOOK_URL", u);
    }
    ctx.next.push("In CI, add SLACK_WEBHOOK_URL as a secret. Try it: exhumo notify --last (preview), then --send.");
  } },
  teams: { label: "Microsoft Teams (channel card)", outputs: ["teams"], async run(ctx) {
    ctx.notify("teams", { webhook_url_env: "TEAMS_WEBHOOK_URL" });
    if (ctx.o.login) { ctx.io.say('Teams channel > ... > Workflows > "Post to a channel when a webhook request is received" > copy the URL.'); ctx.secret("TEAMS_WEBHOOK_URL", await ctx.io.secret("Paste the workflow URL (input hidden): ")); }
    ctx.next.push("In CI, add TEAMS_WEBHOOK_URL as a secret. Try it: exhumo notify --last.");
  } },
  jira: { label: "Jira (issue with the replay)", outputs: ["jira"], async run(ctx) {
    const { o } = ctx;
    const site = o.site || o.base || "https://your-site.atlassian.net";
    ctx.notify("jira", { base_url: site.replace(/\/$/, ""), project: o.project || "PROJ", issue_type: o["issue-type"] || "Bug", email_env: "JIRA_EMAIL", token_env: "JIRA_API_TOKEN", labels: ["exhumo", "flaky"] });
    if (!o.site) ctx.warn("no --site given: edit base_url in .exhumo/config.yml (https://<site>.atlassian.net)");
    if (!o.project) ctx.warn("no --project given: edit project in .exhumo/config.yml");
    if (ctx.o.login) {
      ctx.io.say("id.atlassian.com > Security > API tokens > Create (the account needs Create issues in the project).");
      if (o.email) ctx.secret("JIRA_EMAIL", String(o.email)); else ctx.warn("no --email given: set JIRA_EMAIL in the environment");
      ctx.secret("JIRA_API_TOKEN", await ctx.io.secret("Paste the API token (input hidden): "));
    }
  } },
  linear: { label: "Linear (issue with the replay)", outputs: ["linear"], async run(ctx) {
    ctx.notify("linear", { team_id: ctx.o.team || "00000000-0000-0000-0000-000000000000", token_env: "LINEAR_API_KEY" });
    if (!ctx.o.team) ctx.warn("no --team <team id> given: edit team_id in .exhumo/config.yml (query { teams { nodes { id name } } })");
    if (ctx.o.login) { ctx.io.say("Linear > Settings > Security & access > Personal API keys > New key."); ctx.secret("LINEAR_API_KEY", await ctx.io.secret("Paste the API key (input hidden): ")); }
  } },
  webhook: { label: "any HTTP endpoint (signed JSON)", outputs: ["webhook"], async run(ctx) {
    if (!ctx.o.url || !/^https:\/\//.test(ctx.o.url)) throw new Error("exhumo connect webhook --url https://... (https only)");
    ctx.notify("webhook", { url: ctx.o.url, secret_env: "EXHUMO_WEBHOOK_SECRET" });
    if (ctx.o.login) ctx.secret("EXHUMO_WEBHOOK_SECRET", await ctx.io.secret("Paste the signing secret (input hidden): "));
  } },
};
SETUPS["github-actions"] = SETUPS.github; SETUPS["gitlab-ci"] = SETUPS.gitlab;

/**
 * Run one setup. io: {say, secret(prompt), fetch, sleep, env}. Returns {files, secrets, next, warnings, gated}.
 * With dryRun nothing is written (and no credential is asked for).
 */
export async function connect(system, { root = process.cwd(), o = {}, io = {}, env = process.env, setup = null } = {}) {
  const s = setup || SETUPS[system]; if (!s) return null;   // setup: a setup defined elsewhere (lib/quarantine-ci.mjs)
  io = { say, secret: (p) => readSecret(p), fetch: globalThis.fetch, sleep: undefined, env, ...io };
  const det = detectRepo(root, { env, git: o.git !== false });
  const cfgFile = join(root, ".exhumo", "config.yml");
  let cfg = existsSync(cfgFile) ? readFileSync(cfgFile, "utf8") : null;
  const out = { system, files: [], secrets: [], next: [], warnings: [], gated: [], dryRun: !!o["dry-run"] };
  const login = o.login !== false && !o["no-login"] && !o["dry-run"];
  const ctx = { det, io, o: { ...o, login }, next: out.next,
    warn: (w) => out.warnings.push(w),
    file: (rel, text, { why = "", overwrite = false } = {}) => {
      const f = join(root, rel); const exists = existsSync(f);
      if (exists && !overwrite && !o.force) { out.files.push({ path: rel, action: "kept (exists; --force rewrites it)" }); return; }
      if (exists && readFileSync(f, "utf8") === text) { out.files.push({ path: rel, action: "unchanged" }); return; }
      out.files.push({ path: rel, action: exists ? "updated" : "created", why, text });
      if (!out.dryRun) { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); }
    },
    notify: (name, obj) => { cfg = setNotify(cfg, name, obj, { dry_run: "false" }); },
    secret: (name, value) => { if (!value) throw new Error(`no value for ${name}`); out.secrets.push(name); ctx._vals = { ...ctx._vals, [name]: value }; },
  };
  await s.run(ctx);
  const plan = currentPlan({ env });
  for (const t of s.outputs) if (!allows(plan, `notify.${t}`)) out.gated.push(upsell(`notify.${t}`, plan, { done: `${SYSTEMS[t]?.name || t} is set up: previews (exhumo notify --last) work on every plan.` }));
  if (cfg != null) ctx.file(".exhumo/config.yml", cfg, { overwrite: true });   // a setup with no output (quarantine) may leave it alone
  if (!existsSync(join(root, ".exhumo", ".gitignore"))) ctx.file(".exhumo/.gitignore", GITIGNORE);
  if (ctx._vals && !out.dryRun) out.credentialFile = saveCredentials(ctx._vals, { env, root }).file;
  return out;
}

/** `exhumo connect` with no system: what this repo is, what is connected, the one command to run next. */
export function overview(root = process.cwd(), { env = process.env, git = true } = {}) {
  const det = detectRepo(root, { env, git });
  const cfg = loadConfig(root);
  const names = { slack: ["SLACK_WEBHOOK_URL"], teams: ["TEAMS_WEBHOOK_URL"], jira: ["JIRA_EMAIL", "JIRA_API_TOKEN"], linear: ["LINEAR_API_KEY"], github: ["GITHUB_TOKEN"], gitlab: ["GITLAB_TOKEN"], webhook: [], pagerduty: ["PAGERDUTY_API_TOKEN"] };
  const plan = currentPlan({ env });
  const outs = Object.keys(names).map((t) => {
    const on = !!cfg.notify.targets[t];
    const tc = cfg.notify.targets[t] || {};
    const envNames = on ? Object.entries(tc).filter(([k]) => /_env$/.test(k)).map(([, v]) => v) : names[t];
    const cred = credentialStatus(envNames, { env });
    return { target: t, connected: on, credentials: cred, ready: on && Object.values(cred).every((v) => v !== "missing"), plan: allows(plan, `notify.${t}`) ? "included" : "Team" };
  });
  const ciRec = det.ci === "github-actions" ? "github" : det.ci === "gitlab-ci" ? "gitlab" : det.ci;
  const ciDone = (det.ci === "github-actions" && existsSync(join(root, ".github", "workflows", "exhumo.yml"))) || (det.ci === "gitlab-ci" && existsSync(join(root, ".gitlab", "exhumo.gitlab-ci.yml")));
  const first = det.langs.includes("go") ? "exhumo flaky -- go test ./..." : det.langs.includes("python") ? "exhumo flaky -- pytest" : det.langs.includes("node") ? "exhumo flaky -- node --test" : "exhumo gallery replay grpc-go-6854";
  const recommend = [];
  if (!ciDone && ciRec) recommend.push(`exhumo connect ${ciRec}${SETUPS[ciRec] ? "" : "   (prints the steps)"}`);
  if (!outs.some((x) => x.connected && ["slack", "teams"].includes(x.target))) recommend.push("exhumo connect slack   (or teams)");
  return { det, outputs: outs, plan: plan.id, first, recommend, ciDone };
}

export function overviewText(v) {
  const d = v.det;
  const L = [`This repository: ${[d.langs.join(" + ") || "no Go/Python/Node project file found", d.remote ? `on ${d.remote.host === "other" ? d.remote.server : d.remote.host === "github" ? "GitHub" : "GitLab"} (${d.remote.name})` : "no git remote"].join(", ")}`,
    `CI: ${d.ci ? `${SYSTEMS[d.ci]?.name || d.ci} (${d.why})${v.ciDone ? ", Exhumo step present" : ""}` : "none detected"}${d.workflows.length ? `; test workflows: ${d.workflows.map((w) => w.name).join(", ")}` : ""}`, "",
    "Results go to:"];
  for (const x of v.outputs) {
    const c = Object.entries(x.credentials);
    L.push(`  ${x.connected ? (x.ready ? "[ready]    " : "[needs key]") : "[ -- ]     "} ${x.target.padEnd(10)}${x.connected ? c.map(([k, s]) => `${k}: ${s}`).join(", ") : ""}${x.plan === "Team" ? "   (Team plan to send; previews work now)" : ""}`);
  }
  L.push("", `Try it now, on this machine: ${v.first}   then: exhumo ui`);
  if (v.recommend.length) L.push(`Next: ${v.recommend.join("\n      ")}`);
  L.push(`More inputs (Sentry, Datadog, OpenTelemetry, PagerDuty, Jenkins, CircleCI, Buildkite, logs): exhumo connect <name> --print`);
  return L.join("\n") + "\n";
}

export function resultText(r) {
  const L = [`exhumo connect ${r.system}${r.dryRun ? " (dry run: nothing written)" : ""}`];
  for (const f of r.files) L.push(`  ${f.action.padEnd(8)} ${f.path}${f.why ? `   ${f.why}` : ""}`);
  if (r.secrets.length) L.push(`  stored   ${r.secrets.join(", ")} in ${r.credentialFile || credentialsPath()} (mode 600, outside the repository)`);
  for (const w of r.warnings) L.push(`  note     ${w}`);
  for (const g of r.gated) L.push(`  plan     ${g.text}`);
  if (r.next.length) L.push("", ...r.next);
  return L.join("\n") + "\n";
}

export { connectText };
