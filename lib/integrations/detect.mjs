// What is this repository? Read-only detection for `exhumo connect`: the CI system (from the CI's own environment
// when running inside it, else from the files the repo carries), the code host (git remote), the languages, and the
// test workflows a flaky hunt should follow. Nothing is run but `git config --get remote.origin.url`.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { detectCi } from "./in/ci.mjs";

const CI_FILES = [
  ["github-actions", (r) => ls(join(r, ".github", "workflows")).some((f) => /\.ya?ml$/.test(f))],
  ["gitlab-ci", (r) => existsSync(join(r, ".gitlab-ci.yml"))],
  ["circleci", (r) => existsSync(join(r, ".circleci", "config.yml"))],
  ["buildkite", (r) => existsSync(join(r, ".buildkite"))],
  ["jenkins", (r) => existsSync(join(r, "Jenkinsfile"))],
];
const ls = (d) => { try { return readdirSync(d); } catch { return []; } };
const read = (f) => { try { return readFileSync(f, "utf8"); } catch { return ""; } };

/** origin URL -> {host: github|gitlab|other, url, name: owner/repo} */
export function parseRemote(url) {
  if (!url) return null;
  const u = url.trim().replace(/\.git$/, "").replace(/^git@([^:]+):/, "https://$1/").replace(/^ssh:\/\/git@([^/]+)\//, "https://$1/").replace(/\/\/[^@/]+@/, "//");
  const m = /^https?:\/\/([^/]+)\/(.+)$/.exec(u); if (!m) return null;
  const host = /(^|\.)github\.com$/.test(m[1]) ? "github" : /gitlab/.test(m[1]) ? "gitlab" : "other";
  return { host, server: m[1], url: u, name: m[2] };
}

/** Workflows of a GitHub repo that run tests: their `name:` (what workflow_run listens to). */
export function testWorkflows(root) {
  const d = join(root, ".github", "workflows");
  return ls(d).filter((f) => /\.ya?ml$/.test(f) && !/^exhumo/.test(f)).map((f) => ({ file: f, text: read(join(d, f)) }))
    .filter((w) => /go test|gotestsum|make test|npm (run )?test|pytest|cargo test/.test(w.text))
    .map((w) => ({ file: w.file, name: (/^name:\s*["']?([^"'\n#]+?)["']?\s*$/m.exec(w.text) || [])[1] || w.file.replace(/\.ya?ml$/, "") }));
}

export function detectRepo(root, { env = process.env, git = true } = {}) {
  const inside = detectCi(env);
  const files = CI_FILES.filter(([, t]) => t(root)).map(([k]) => k);
  const remote = git ? parseRemote(spawnSync("git", ["config", "--get", "remote.origin.url"], { cwd: root, encoding: "utf8" }).stdout) : null;
  const langs = [existsSync(join(root, "go.mod")) && "go", existsSync(join(root, "package.json")) && "node", (existsSync(join(root, "pyproject.toml")) || existsSync(join(root, "setup.py")) || existsSync(join(root, "pytest.ini"))) && "python", existsSync(join(root, "Cargo.toml")) && "rust"].filter(Boolean);
  // the CI to set up: the one we run in, else the one the repo carries, else the code host's own
  const ci = inside || files[0] || (remote?.host === "github" ? "github-actions" : remote?.host === "gitlab" ? "gitlab-ci" : null);
  const why = inside ? `running inside ${inside}` : files[0] ? `found ${({ "github-actions": ".github/workflows/", "gitlab-ci": ".gitlab-ci.yml", circleci: ".circleci/config.yml", buildkite: ".buildkite/", jenkins: "Jenkinsfile" })[files[0]]}` : remote ? `remote ${remote.server}` : "nothing found";
  const goMod = read(join(root, "go.mod"));
  return { root, ci, why, ciFiles: files, inside, remote, langs, module: (/^module\s+(\S+)/m.exec(goMod) || [])[1] || null,
    workflows: files.includes("github-actions") ? testWorkflows(root) : [], config: existsSync(join(root, ".exhumo", "config.yml")) };
}
