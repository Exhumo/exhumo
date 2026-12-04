// Quarantine lane, inputs: the lists of tests a team already knows are flaky. Each source is a pure parser of the
// payload the tool's public API returns (or of a file the team keeps), plus the HTTP request that fetches it.
// Requests carry secrets only as ${ENV} placeholders, filled at send time (as lib/integrations/notify.mjs does);
// the tests parse recorded fixtures (test/fixtures/quarantine/) and never call a live API.
//
//   trunk        Trunk Flaky Tests   GET  https://api.trunk.io/v2/tests?quarantineState=quarantined (cursor pages)
//                                    (the older POST /v1/flaky-tests/list-quarantined-tests shape is parsed too)
//   buildpulse   BuildPulse          GET  https://platform.buildpulse.io/api/v1/flaky/tests?repository=OWNER/REPO
//   datadog      Datadog Test Opt.   POST https://api.<site>/api/v2/test/flaky-test-management/tests
//   buildkite    Buildkite Test Eng. GET  .../analytics/organizations/ORG/suites/SUITE/tests/muted (or ?labels=flaky)
//   gitlab       GitLab test report  GET  /projects/:id/pipelines/:pid/test_report (recent_failures: failed on the
//                                         default branch in the last 14 days, yet passed in this pipeline)
//   list         a plain file: one test per line (Go "./pkg TestName", "pkg/path.TestName", pytest "f.py::t",
//                node "test/x.test.js"), "#" comments
//   junit        JUnit history: a directory (or files) of JUnit XML / go test -json reports from past CI runs; a test
//                that failed in some runs and passed in others (or passed on a retry) is flaky
// GitHub has no flaky-test API of its own: use junit (artifacts of past runs, `gh run download`) or list.
//
// Every parser returns entries: { lang, name, pkg?, file?, cmd?, source, sourceId?, url?, rate?, runs?, fails?,
// quarantined: bool, signature? }.
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname, relative, extname } from "node:path";
import { parseJUnit, parseGoTestJson } from "./integrations/in/ci.mjs";

const isGoName = (n) => /^(Test|Example|Fuzz)\w*/.test(n || "");
const top = (n) => String(n || "").split("/")[0];
const num = (x) => (x == null || x === "" || Number.isNaN(+x) ? undefined : +x);

/** A test name + its container from a flake tool -> a lane entry. classLike: Go import path, pytest module, ... */
export function entryOf({ name, classLike, file, source, sourceId, url, rate, runs, fails, quarantined = true, signature }) {
  name = String(name || "").trim(); if (!name) return null;
  const f = file ? String(file).replace(/^\.\//, "") : undefined;
  let lang, pkg, test = name;
  if (/\.py$/.test(f || "") || /::/.test(name) || /\.py::/.test(classLike || "")) {
    lang = "python";
    if (name.includes("::")) { const i = name.indexOf("::"); return { lang, name, file: f || (name.slice(0, i).endsWith(".py") ? name.slice(0, i) : undefined), source, sourceId, url, rate, runs, fails, quarantined, signature }; }
    // pytest JUnit: classname "tests.test_x.TestY" or "tests.test_x", name "test_z"
    const mod = String(classLike || "").split(".").filter(Boolean);
    const cls = mod.length && /^[A-Z]/.test(mod.at(-1)) ? mod.pop() : null;
    const path = f || (mod.length ? mod.join("/") + ".py" : undefined);
    test = [path, cls, name].filter(Boolean).join("::");
    return { lang, name: test, file: path, source, sourceId, url, rate, runs, fails, quarantined, signature };
  }
  if (/\.(m?[jt]sx?|cjs)$/.test(f || "") && !isGoName(name)) return { lang: "node", name, file: f, source, sourceId, url, rate, runs, fails, quarantined, signature };
  if (isGoName(top(name)) || /_test\.go$/.test(f || "")) {
    lang = "go";
    pkg = f && /\.go$/.test(f) ? "./" + (dirname(f) === "." ? "" : dirname(f)) : classLike || undefined;
    if (pkg === "./") pkg = ".";
    return { lang, name: test, pkg, file: f, source, sourceId, url, rate, runs, fails, quarantined, signature };
  }
  return { lang: "unknown", name, pkg: classLike || undefined, file: f, source, sourceId, url, rate, runs, fails, quarantined, signature };
}

// ------------------------------------------------------------------ Trunk
/** v2 GET /v2/tests (TestList: data[], nextCursor, hasMore) or v1 list-quarantined-tests (quarantined_tests[], page). */
export function parseTrunk(doc) {
  const rows = Array.isArray(doc?.data) ? doc.data : Array.isArray(doc?.quarantined_tests) ? doc.quarantined_tests : [];
  const out = rows.map((t) => entryOf({
    name: t.name, classLike: t.className ?? t.classname ?? t.parentName ?? t.parent, file: t.file, source: "trunk", sourceId: t.id ?? t.test_case_id, url: t.url,
    // v2 rows say quarantineState; every row of the v1 list-quarantined-tests endpoint is quarantined
    rate: num(t.metrics?.failureRate), quarantined: t.quarantineState ? t.quarantineState === "quarantined" : true,
  })).filter(Boolean);
  const next = doc?.nextCursor ?? doc?.page?.next_page_token ?? null;
  return { entries: out, next: doc?.hasMore === false ? null : next || null };
}
export function trunkRequest({ cursor, collection, allFlaky = false } = {}) {
  const q = new URLSearchParams({ limit: "100", ...(allFlaky ? { status: "flaky" } : { quarantineState: "quarantined" }), ...(collection ? { testCollectionId: collection } : {}), ...(cursor ? { cursor } : {}) });
  return { source: "trunk", method: "GET", url: `https://api.trunk.io/v2/tests?${q}`, headers: { Authorization: "Bearer ${TRUNK_API_TOKEN}", Accept: "application/json" } };
}

// ------------------------------------------------------------------ BuildPulse
/** GET /api/v1/flaky/tests: { count, tests: [{id, name, suite, class, file, ...}], metadata: {after, limit} } */
export function parseBuildPulse(doc) {
  const out = (doc?.tests || []).map((t) => entryOf({ name: t.name, classLike: t.class ?? t.suite, file: t.file, source: "buildpulse", sourceId: t.id, url: t.url,
    rate: num(t.flakiness ?? t.flake_rate), quarantined: t.quarantined !== false })).filter(Boolean);
  return { entries: out, next: doc?.metadata?.after || null };
}
export function buildpulseRequest({ repository, cursor, allFlaky = false } = {}) {
  const q = new URLSearchParams({ repository: repository || "OWNER/REPO", limit: "100", ...(allFlaky ? { quarantine: "false" } : {}), ...(cursor ? { after: cursor } : {}) });
  return { source: "buildpulse", method: "GET", url: `https://platform.buildpulse.io/api/v1/flaky/tests?${q}`, headers: { Authorization: "Bearer ${BUILDPULSE_API_TOKEN}", Accept: "application/json" } };
}

// ------------------------------------------------------------------ Datadog Test Optimization
/** POST /api/v2/test/flaky-test-management/tests: { data: [{id, type: flaky_test, attributes: {...}}], meta.pagination.next_page } */
export function parseDatadog(doc, { allFlaky = false } = {}) {
  const out = (doc?.data || []).filter((d) => d?.attributes).map((d) => {
    const a = d.attributes;
    const st = a.flaky_state;
    if (st === "fixed" || st === "disabled" && !allFlaky) return null;
    if (!allFlaky && st && st !== "quarantined") return null;
    const md = a.test_run_metadata || {};
    return entryOf({ name: a.name, classLike: a.suite || a.module, file: md.source_file, source: "datadog", sourceId: d.id,
      rate: a.test_stats?.failure_rate_pct != null ? a.test_stats.failure_rate_pct / 100 : undefined, quarantined: st === "quarantined", signature: md.error_message ? String(md.error_message).split("\n")[0].slice(0, 200) : undefined });
  }).filter(Boolean);
  return { entries: out, next: doc?.meta?.pagination?.next_page || null };
}
export function datadogRequest({ site = "datadoghq.com", cursor, query, allFlaky = false } = {}) {
  const q = query || (allFlaky ? "flaky_test_state:(active OR quarantined)" : "flaky_test_state:quarantined");
  return { source: "datadog", method: "POST", url: `https://api.${site}/api/v2/test/flaky-test-management/tests`,
    headers: { "Content-Type": "application/json", Accept: "application/json", "DD-API-KEY": "${DD_API_KEY}", "DD-APPLICATION-KEY": "${DD_APP_KEY}" },
    body: { data: { type: "search_flaky_tests_request", attributes: { filter: { query: q }, page: { limit: 100, ...(cursor ? { cursor } : {}) }, sort: "-failure_rate" } } } };
}

// ------------------------------------------------------------------ Buildkite Test Engine
/** muted (quarantine) list or ?labels=flaky: [{id, name, location, file_name, state, labels, reliability, scope}] */
export function parseBuildkite(doc) {
  const rows = Array.isArray(doc) ? doc : doc?.tests || [];
  const out = rows.map((t) => entryOf({ name: t.name, classLike: t.scope, file: t.file_name || String(t.location || "").replace(/:\d+$/, "") || undefined, source: "buildkite", sourceId: t.id, url: t.web_url,
    rate: t.reliability != null ? Math.max(0, 1 - t.reliability / 100) : undefined, runs: num(t.executions_count), fails: num(t.executions_count_by_result?.failed),
    quarantined: t.state === "muted" || t.state === "skipped" })).filter(Boolean);
  return { entries: out, next: null };
}
export function buildkiteRequest({ org = "ORG", suite = "SUITE", allFlaky = false, page } = {}) {
  const base = `https://api.buildkite.com/v2/analytics/organizations/${encodeURIComponent(org)}/suites/${encodeURIComponent(suite)}/tests`;
  return { source: "buildkite", method: "GET", url: allFlaky ? `${base}?labels=flaky&sort_by=reliability&order=asc&per_page=100${page ? `&page=${page}` : ""}` : `${base}/muted`,
    headers: { Authorization: "Bearer ${BUILDKITE_API_TOKEN}", Accept: "application/json", ...(allFlaky ? { "Buildkite-Version": "2026-08-01" } : {}) } };
}

// ------------------------------------------------------------------ GitLab test report (test failure history)
/** GET /projects/:id/pipelines/:pid/test_report: test_suites[].test_cases[] with recent_failures {count, base_branch} */
export function parseGitLab(doc) {
  const out = [];
  for (const s of doc?.test_suites || []) for (const c of s.test_cases || []) {
    const n = c.recent_failures?.count || 0;
    if (!n) continue;   // never failed on the default branch lately: not flaky by this signal
    out.push(entryOf({ name: c.name, classLike: c.classname, file: c.file, source: "gitlab", fails: n, quarantined: c.status !== "failed", signature: c.system_output ? String(c.system_output).split("\n").find((l) => /panic:|FAIL|Error/.test(l))?.slice(0, 200) : undefined }));
  }
  return { entries: out.filter(Boolean), next: null };
}
export function gitlabRequest({ base = "https://gitlab.com", project = "PROJECT_ID", pipeline = "PIPELINE_ID" } = {}) {
  return { source: "gitlab", method: "GET", url: `${base.replace(/\/$/, "")}/api/v4/projects/${encodeURIComponent(project)}/pipelines/${encodeURIComponent(pipeline)}/test_report`, headers: { "PRIVATE-TOKEN": "${GITLAB_TOKEN}" } };
}

// ------------------------------------------------------------------ plain list file
/** One test per line. Go: "./pkg TestX", "./pkg:TestX", "github.com/o/r/pkg.TestX", "TestX" (root package).
 *  pytest: "tests/test_x.py::test_y". node: "test/x.test.js" (whole file) or "test/x.test.js::name".
 *  Optional trailing "# rate=0.002 match=REGEX" keys. */
export function parseList(text) {
  const out = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const [body, meta = ""] = raw.split(/\s#\s?|^#/);
    const line = (body || "").trim(); if (!line) continue;
    const kv = Object.fromEntries([...meta.matchAll(/(\w+)=(\S+)/g)].map((m) => [m[1], m[2]]));
    let e = null;
    if (/\.py(::|$)/.test(line)) e = entryOf({ name: line.includes("::") ? line : line, file: line.split("::")[0], source: "list" });
    else if (/\.(m?[jt]sx?|cjs)(::|$)/.test(line)) { const [f, n] = line.split("::"); e = { lang: "node", name: n || f, file: f, source: "list", quarantined: true }; }
    else {
      let m;
      if ((m = line.match(/^(\S+)[\s:]+((?:Test|Example|Fuzz)\S*)$/))) e = entryOf({ name: m[2], classLike: m[1], source: "list" });
      else if ((m = line.match(/^(\S+)\.((?:Test|Example|Fuzz)[^.\s]*)$/))) e = entryOf({ name: m[2], classLike: m[1], source: "list" });
      else if (/^(Test|Example|Fuzz)\S*$/.test(line)) e = entryOf({ name: line, classLike: ".", source: "list" });
    }
    if (!e) continue;
    if (e.lang === "go" && e.pkg && !e.pkg.startsWith(".") && !e.pkg.includes("/") && !e.pkg.includes(".")) e.pkg = "./" + e.pkg;
    if (kv.rate) e.rate = +kv.rate; if (kv.match) e.match = kv.match; if (kv.image) e.image = kv.image;
    out.push(e);
  }
  return { entries: out, next: null };
}

// ------------------------------------------------------------------ JUnit / go test -json history
const reportFiles = (paths) => paths.flatMap((p) => {
  if (!existsSync(p)) return [];
  if (statSync(p).isDirectory()) return readdirSync(p, { recursive: true }).map((f) => join(p, String(f))).filter((f) => /\.(xml|json|jsonl)$/i.test(f) && statSync(f).isFile()).sort();
  return [p];
});

/** Past CI reports -> flaky tests: failed in some runs and passed in others, or failed then passed in one run. */
export function parseJUnitHistory(paths, { minRuns = 2 } = {}) {
  const per = new Map();
  const files = reportFiles([].concat(paths));
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    const cases = /^\s*</.test(text) ? parseJUnit(text).filter((c) => !c.skipped).map((c) => ({ name: top(c.name), cls: c.classname && c.classname !== c.name ? c.classname : c.suite, file: c.file, failed: c.failed, msg: c.message }))
      : parseGoTestJson(text).flatMap((t) => [...Array(Math.max(1, t.runs || 1))].map((_, i) => ({ name: t.name, cls: t.pkg, failed: i < (t.failures || 0), passedToo: t.passed })));
    const seen = new Map();
    for (const c of cases) {
      const k = `${c.cls || ""}\0${c.name}`;
      const s = seen.get(k) || { name: c.name, cls: c.cls, file: c.file, fail: 0, pass: 0, msg: null }; if (c.failed) { s.fail++; s.msg ||= c.msg; } else s.pass++; seen.set(k, s);
    }
    for (const [k, s] of seen) {
      const p = per.get(k) || { name: s.name, cls: s.cls, file: s.file, runs: 0, failRuns: 0, retried: 0, msg: null };
      p.runs++; if (s.fail) { p.failRuns++; p.msg ||= s.msg; } if (s.fail && s.pass) p.retried++; per.set(k, p);
    }
  }
  const out = [];
  for (const p of per.values()) {
    const flaky = (p.failRuns > 0 && p.failRuns < p.runs && p.runs >= minRuns) || p.retried > 0;
    if (!flaky) continue;
    const e = entryOf({ name: p.name, classLike: p.cls, file: p.file, source: "junit", runs: p.runs, fails: p.failRuns, rate: +(p.failRuns / p.runs).toFixed(4), quarantined: false, signature: p.msg ? String(p.msg).split("\n")[0].slice(0, 200) : undefined });
    if (e) out.push(e);
  }
  return { entries: out, next: null, files: files.length };
}

export const PARSERS = { trunk: parseTrunk, buildpulse: parseBuildPulse, datadog: parseDatadog, buildkite: parseBuildkite, gitlab: parseGitLab };
export const REQUESTS = { trunk: trunkRequest, buildpulse: buildpulseRequest, datadog: datadogRequest, buildkite: buildkiteRequest, gitlab: gitlabRequest };
export const SOURCES = ["trunk", "buildpulse", "datadog", "buildkite", "gitlab", "list", "junit"];
export const SOURCE_ENV = { trunk: ["TRUNK_API_TOKEN"], buildpulse: ["BUILDPULSE_API_TOKEN"], datadog: ["DD_API_KEY", "DD_APP_KEY"], buildkite: ["BUILDKITE_API_TOKEN"], gitlab: ["GITLAB_TOKEN"], list: [], junit: [] };

/** Guess the source of a recorded payload (file given with --from). */
export function detectSource(doc) {
  if (Array.isArray(doc) && doc.some((t) => "file_name" in t || "location" in t)) return "buildkite";
  if (doc?.quarantined_tests || (Array.isArray(doc?.data) && "hasMore" in doc)) return "trunk";
  if (Array.isArray(doc?.data) && doc.data[0]?.type === "flaky_test") return "datadog";
  if (Array.isArray(doc?.tests) && ("count" in doc || "metadata" in doc)) return "buildpulse";
  if (Array.isArray(doc?.test_suites)) return "gitlab";
  return null;
}

/** Fill ${ENV} placeholders; missing variables are an error naming the variable (never its value). */
export function fillRequest(req, env = process.env) {
  const need = (k) => { if (!env[k]) throw new Error(`environment variable ${k} is not set (the ${req.source} API token)`); return env[k]; };
  // only the source's own token variables, and only in headers: a URL is built from options and config.yml values
  // (a PR can change those), so a ${GITHUB_TOKEN} there must stay text, never become a secret sent to a host
  const allowed = new Set(SOURCE_ENV[req.source] || []);
  const fill = (s) => String(s).replace(/\$\{(\w+)\}/g, (m, k) => (allowed.has(k) ? need(k) : m));
  checkSourceUrl(req, env);
  return { ...req, url: req.url, headers: Object.fromEntries(Object.entries(req.headers || {}).map(([k, v]) => [k, fill(v)])) };
}
/** where a source's token may be sent: https only, and the vendor's own API host (GitLab: the configured instance) */
const SOURCE_HOSTS = { trunk: /^api\.trunk\.io$/, buildpulse: /^platform\.buildpulse\.io$/, buildkite: /^api\.buildkite\.com$/, datadog: /^api\.(?:[a-z0-9-]+\.)*(?:datadoghq\.com|datadoghq\.eu|ddog-gov\.com)$/ };
/** GitLab: gitlab.com, this pipeline's own instance (CI_SERVER_HOST), or a host named in EXHUMO_GITLAB_HOSTS */
const gitlabHostOk = (h, env) => h === "gitlab.com" || (env.CI_SERVER_HOST && h === env.CI_SERVER_HOST) || String(env.EXHUMO_GITLAB_HOSTS || "").split(",").map((x) => x.trim()).filter(Boolean).includes(h);
export function checkSourceUrl(req, env = process.env) {
  let u; try { u = new URL(req.url); } catch { throw new Error(`${req.source}: not a URL: ${String(req.url).slice(0, 80)}`); }
  if (u.protocol !== "https:" || u.username || u.password) throw new Error(`${req.source}: the API URL must be https:// without credentials (${u.origin})`);
  const re = SOURCE_HOSTS[req.source];
  if (re && !re.test(u.hostname)) throw new Error(`${req.source}: refusing to send the API token to ${u.hostname} (not the ${req.source} API host)`);
  if (req.source === "gitlab" && !gitlabHostOk(u.hostname, env)) throw new Error(`gitlab: refusing to send GITLAB_TOKEN to ${u.hostname}: a self-managed instance must be this pipeline's own (CI_SERVER_HOST) or listed in EXHUMO_GITLAB_HOSTS`);
  if (/\$\{/.test(decodeURIComponent(u.href))) throw new Error(`${req.source}: the API URL contains a \${...} placeholder`);
  return u;
}

/**
 * Read every page of a source. `fetchImpl` is the network (globalThis.fetch in CI); tests pass a stub that serves
 * recorded fixtures. Returns { entries, pages, requests } with requests as sent minus the secrets.
 */
export async function fetchSource(source, opts = {}, { env = process.env, fetchImpl = globalThis.fetch, maxPages = 50 } = {}) {
  const parse = PARSERS[source]; const mk = REQUESTS[source];
  if (!parse || !mk) throw new Error(`${source} is not an API source (use --from <file> for list and junit)`);
  const entries = [], requests = []; let cursor = null, pages = 0, page = 1;
  if (source === "gitlab" && (!opts.pipeline || opts.pipeline === "latest")) {
    // the newest pipeline of the default branch (or --ref): its test report carries the 14-day failure history
    const base = (opts.base || "https://gitlab.com").replace(/\/$/, "");
    const req = { source, method: "GET", url: `${base}/api/v4/projects/${encodeURIComponent(opts.project || "PROJECT_ID")}/pipelines/latest${opts.ref ? `?ref=${encodeURIComponent(opts.ref)}` : ""}`, headers: { "PRIVATE-TOKEN": "${GITLAB_TOKEN}" } };
    requests.push(req); const r = fillRequest(req, env);
    const res = await fetchImpl(r.url, { method: "GET", headers: r.headers });
    if (!res.ok) throw new Error(`gitlab: HTTP ${res.status} from ${req.url.split("?")[0]}`);
    opts = { ...opts, pipeline: (await res.json()).id };
  }
  do {
    const req = mk({ ...opts, cursor, page });
    requests.push(req);
    const r = fillRequest(req, env);
    const res = await fetchImpl(r.url, { method: r.method, headers: r.headers, ...(r.body ? { body: JSON.stringify(r.body) } : {}) });
    if (!res.ok) throw new Error(`${source}: HTTP ${res.status} from ${req.url.split("?")[0]}${res.status === 401 || res.status === 403 ? " (check the token and its scope)" : res.status === 429 ? " (rate limited: try again later)" : ""}`);
    const doc = await res.json();
    const p = parse(doc, opts);
    entries.push(...p.entries); pages++; page++;
    cursor = p.next;
  } while (cursor && pages < maxPages);
  return { entries, pages, requests };
}

/** --from <file>: a recorded API payload (JSON), a list file, or JUnit history (dir / XML / go test -json). */
export function readSourceFile(path, { source, allFlaky = false } = {}) {
  if (existsSync(path) && statSync(path).isDirectory()) return { source: "junit", ...parseJUnitHistory([path]) };
  const text = readFileSync(path, "utf8");
  if (source === "junit" || /^\s*</.test(text) || (source !== "list" && /^\{"Time"/m.test(text))) return { source: "junit", ...parseJUnitHistory([path]) };
  if (source === "list" || (extname(path) !== ".json" && !/^\s*[[{]/.test(text))) return { source: "list", ...parseList(text) };
  const doc = JSON.parse(text);
  const s = source || detectSource(doc);
  if (!s || !PARSERS[s]) throw new Error(`${path}: cannot tell which flake tool this payload comes from (pass --source trunk|buildpulse|datadog|buildkite|gitlab)`);
  return { source: s, ...PARSERS[s](doc, { allFlaky }) };
}

/** Go: map an import path (from a flake tool) to a package directory of this checkout, using its go.mod files. */
export function goModules(root) {
  const mods = [];
  const walk = (d, depth) => {
    let names; try { names = readdirSync(d); } catch { return; }
    if (names.includes("go.mod")) { const m = readFileSync(join(d, "go.mod"), "utf8").match(/^module\s+(\S+)/m); if (m) mods.push({ dir: d, path: m[1] }); }
    if (depth >= 3) return;
    for (const n of names) if (!/^(\.|node_modules$|vendor$|testdata$)/.test(n)) { const p = join(d, n); try { if (statSync(p).isDirectory()) walk(p, depth + 1); } catch {} }
  };
  walk(root, 0);
  return mods.sort((a, b) => b.path.length - a.path.length);
}

/** Resolve a Go entry's package to {moduleDir, pkg: "./rel"} relative to the module, or null. */
export function resolveGoPkg(e, root, mods = goModules(root)) {
  if (e.lang !== "go") return null;
  const p = e.pkg || ".";
  if (p === "." || p.startsWith("./")) {
    const abs = join(root, p);
    const m = mods.filter((x) => abs === x.dir || abs.startsWith(x.dir + "/")).sort((a, b) => b.dir.length - a.dir.length)[0];
    if (!m) return null;
    const rel = relative(m.dir, abs);
    return { moduleDir: m.dir, pkg: rel ? "./" + rel : "." };
  }
  const m = mods.find((x) => p === x.path || p.startsWith(x.path + "/"));
  if (!m) return null;
  const rest = p.slice(m.path.length).replace(/^\//, "");
  return { moduleDir: m.dir, pkg: rest ? "./" + rest : "." };
}
