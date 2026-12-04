// Plans and limits: Free, Team, Business. Configuration and limits only; there is no billing in the CLI.
//
// What is never limited, on any plan: the engine on your own machines and CI (hunt, replay, explain, verify-fix,
// flaky, record, gallery, atlas lookup, MCP, `exhumo ui`). The limits are on what a team shares: trackers, history,
// a private team atlas, certificates for private code, org policies. A limit never breaks a command: the free result
// is complete, and the gated part says what it would do and how to get it (an "upsell moment", see upsell()).
//
// The open-source build has no licence check: without a licence, the plan in force is "open" (everything included,
// nothing gated). The Free / Team / Business model below is kept for a future hosted offering; it applies only with
// EXHUMO_EDITION=hosted (the tests use it), where a missing licence means Free.
//
// A licence is a token `exl1.<payload>.<signature>` (base64url JSON, Ed25519) stored at $EXHUMO_HOME/license
// (default ~/.exhumo/license) or given in EXHUMO_LICENSE (CI). The signature is checked offline against the public
// keys below; no request is made. This build trusts no key (LICENSE_KEYS is empty), so no licence verifies.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { createPublicKey, verify as edVerify } from "node:crypto";
import { spawnSync } from "node:child_process";

// no domain is chosen yet: plans are described in the package (docs/plans.md) and by `exhumo plan`
export const PRICING_URL = "docs/plans.md";

/** Keys that sign licences (SPKI DER, base64). None in the open-source build. The private key never leaves the issuer. */
export const LICENSE_KEYS = [];

export const PLANS = {
  open: { id: "open", label: "Open source", price: "$0", who: "everyone: this build has no licence check",
    historyDays: 400, hostedSeedMinutes: 0, members: Infinity, quarantine: { repos: Infinity, seedsPerDay: 20000 },
    outputs: ["github", "gitlab", "slack", "teams", "jira", "linear", "pagerduty", "webhook"],
    features: ["atlas.team", "certify.private", "policy.org", "sso", "audit", "dashboard.history", "quarantine.repos", "quarantine.budget"] },
  free: { id: "free", label: "Free", price: "$0", who: "individuals and open-source projects",
    historyDays: 14, hostedSeedMinutes: 300, members: 5, quarantine: { repos: 1, seedsPerDay: 150 },
    outputs: ["github", "gitlab", "slack", "teams"],
    features: [] },
  team: { id: "team", label: "Team", price: "$99 per org per month", who: "a team that shares flaky-test triage",
    historyDays: 90, hostedSeedMinutes: 5000, members: 25, quarantine: { repos: 25, seedsPerDay: 3000 },
    outputs: ["github", "gitlab", "slack", "teams", "jira", "linear", "pagerduty", "webhook"],
    features: ["atlas.team", "certify.private"] },
  business: { id: "business", label: "Business", price: "$499 per org per month", who: "an engineering org with policies",
    historyDays: 400, hostedSeedMinutes: 25000, members: Infinity, quarantine: { repos: Infinity, seedsPerDay: 20000 },
    outputs: ["github", "gitlab", "slack", "teams", "jira", "linear", "pagerduty", "webhook"],
    features: ["atlas.team", "certify.private", "policy.org", "sso", "audit"] },
};
const ORDER = ["free", "team", "business"];

/** What each gated feature gives, in the words the CLI and the dashboard use. */
export const FEATURES = {
  "notify.jira": { plan: "team", what: "Jira issues with the replay and the proof" },
  "notify.linear": { plan: "team", what: "Linear issues with the replay and the proof" },
  "notify.pagerduty": { plan: "team", what: "the reproduction as a note on the PagerDuty incident" },
  "notify.webhook": { plan: "team", what: "every result sent, signed, to your own endpoint" },
  "dashboard.history": { plan: "team", what: "90 days of dashboard history, or 13 months on Business" },
  "atlas.team": { plan: "team", what: "a private team crash atlas, shared by the whole org and matched by every CI run (hosted)" },
  "certify.private": { plan: "team", what: "the PR comment and badge of certificates for private repositories" },
  "quarantine.repos": { plan: "team", what: "the quarantine lane on up to 25 repositories, or unlimited on Business" },
  "quarantine.budget": { plan: "team", what: "3,000 quarantine seeds a day, or 20,000 on Business" },
  "policy.org": { plan: "business", what: "org policies, such as: no merge of a flaky-test fix without a proof" },
  sso: { plan: "business", what: "SSO (SAML / OIDC) for the hosted dashboard" },
  audit: { plan: "business", what: "an audit log of every replay, proof and certificate" },
};

export const exhumoHome = (env = process.env) => env.EXHUMO_HOME || join(homedir(), ".exhumo");
export const licensePath = (env = process.env) => join(exhumoHome(env), "license");

const b64u = (s) => Buffer.from(s, "base64url");

/** Check a licence token. Returns {ok, plan, org, exp, error}. `keys` is for tests (SPKI DER base64 list). */
export function verifyLicense(token, { keys = LICENSE_KEYS, now = Date.now() } = {}) {
  const m = /^exl1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(token || "").trim());
  if (!m) return { ok: false, error: "not an Exhumo licence (expected exl1.<payload>.<signature>)" };
  const msg = Buffer.from(`exl1.${m[1]}`), sig = b64u(m[2]);
  const good = keys.some((k) => { try { return edVerify(null, msg, createPublicKey({ key: Buffer.from(k, "base64"), format: "der", type: "spki" }), sig); } catch { return false; } });
  if (!good) return { ok: false, error: "the licence signature does not check out" };
  let p; try { p = JSON.parse(b64u(m[1]).toString("utf8")); } catch { return { ok: false, error: "unreadable licence payload" }; }
  if (!PLANS[p.plan]) return { ok: false, error: `unknown plan ${p.plan}` };
  if (p.exp && Date.parse(p.exp) < now) return { ok: false, expired: true, plan: p.plan, org: p.org, exp: p.exp, error: `the ${PLANS[p.plan].label} licence of ${p.org} expired on ${p.exp.slice(0, 10)}` };
  return { ok: true, plan: p.plan, org: p.org || null, exp: p.exp || null, seats: p.seats || null };
}

/** true when the hosted plan model applies (EXHUMO_EDITION=hosted); the open-source build otherwise */
export const hostedEdition = (env = process.env) => env.EXHUMO_EDITION === "hosted";

/** The plan in force: EXHUMO_LICENSE, else the stored licence, else Open source (or Free with EXHUMO_EDITION=hosted). Never throws. */
export function currentPlan({ env = process.env, keys, now } = {}) {
  const base = hostedEdition(env) ? PLANS.free : PLANS.open;
  let token = env.EXHUMO_LICENSE, source = "EXHUMO_LICENSE";
  if (!token) { try { token = readFileSync(licensePath(env), "utf8"); source = licensePath(env); } catch { token = null; } }
  if (!token) return { ...base, licensed: false, source: null };
  const v = verifyLicense(token, { keys, now });
  if (!v.ok) return { ...base, licensed: false, source, problem: v.error };
  return { ...PLANS[v.plan], licensed: true, org: v.org, exp: v.exp, source };
}

export function storeLicense(token, { env = process.env, keys } = {}) {
  const v = verifyLicense(token, { keys });
  if (!v.ok) throw new Error(v.error);
  const f = licensePath(env); mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
  writeFileSync(f, String(token).trim() + "\n", { mode: 0o600 });
  return { ...v, file: f };
}

const rank = (id) => ORDER.indexOf(id);
/** Is `feature` included in `plan`? feature: a FEATURES key, or "notify.<target>" for any output. */
export function allows(plan, feature) {
  if (feature.startsWith("notify.")) { const t = feature.slice(7); return !FEATURES[feature] || plan.outputs.includes(t); }
  const f = FEATURES[feature]; if (!f) return true;
  return plan.features.includes(feature) || rank(plan.id) >= rank(f.plan);
}

/** The friendly sentence shown where a limit is reached: what you got, what the plan adds, how to get it. */
export function upsell(feature, plan = currentPlan(), { done = "" } = {}) {
  const f = FEATURES[feature] || { plan: "team", what: feature };
  const need = PLANS[f.plan];
  return { feature, plan: plan.id, needs: need.id, needsLabel: need.label, price: need.price,
    text: `${done ? done + " " : ""}The ${need.label} plan (${need.price}) adds ${f.what}. Compare plans: exhumo plan; activate a licence: exhumo plan --activate <licence>.` };
}

/**
 * Repo visibility: the config (or --visibility), GitLab CI_PROJECT_VISIBILITY, the GitHub event payload; outside CI,
 * a directory that is not a git repository or has no remote is "local" (a scratch module, the demo: nothing is
 * private there); a repository with a remote whose visibility no one states is "unknown".
 */
export function repoVisibility({ env = process.env, config = {}, root = process.cwd() } = {}) {
  if (config.repo?.visibility) return String(config.repo.visibility);
  if (env.CI_PROJECT_VISIBILITY) return env.CI_PROJECT_VISIBILITY === "public" ? "public" : "private";
  if (env.GITHUB_EVENT_PATH && existsSync(env.GITHUB_EVENT_PATH)) {
    try { const e = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")); const r = e.repository || e.workflow_run?.repository; if (r && "private" in r) return r.private ? "private" : "public"; } catch {}
  }
  return hasGitRemote(root) ? "unknown" : "local";
}

/** true when `root` is inside a git work tree with at least one remote (git missing or no repository: false) */
export function hasGitRemote(root = process.cwd()) {
  try { const r = spawnSync("git", ["-C", root, "remote"], { encoding: "utf8", timeout: 5000 }); return r.status === 0 && r.stdout.trim().length > 0; } catch { return false; }
}

/**
 * Certificates: everything on every plan; on Free, the PR comment and badge are for public repositories and local
 * directories (no git remote). A private (or unknown) repository needs Team for them. For `exhumo certify`.
 * The text never states the verdict: it is printed after PROVEN and NOT PROVEN alike.
 */
export function certifyGate({ env = process.env, config = {}, plan = currentPlan({ env }), root = process.cwd() } = {}) {
  const vis = repoVisibility({ env, config, root });
  if (vis === "public" || vis === "local" || allows(plan, "certify.private")) return { ok: true, visibility: vis, plan: plan.id };
  return { ok: false, visibility: vis, plan: plan.id, ...upsell("certify.private", plan, { done: "The certificate and summary.md are saved locally." }),
    hint: vis === "unknown" ? "Exhumo could not tell whether this repository is public: if it is, set repo.visibility: public in .exhumo/config.yml (or pass --visibility public)." : null };
}

/** `exhumo plan` text: the plan in force, what is included, what the next plan adds. */
export function planText(p = currentPlan()) {
  if (p.id === "open") return ["Plan: Open source. Everything is included and nothing is gated: this build has no licence check.", "",
    "The engine (hunt, replay, explain, verify-fix, flaky, record, gallery, atlas, MCP, exhumo ui), certificates for any",
    "repository, every output (GitHub, GitLab, Slack, Teams, Jira, Linear, PagerDuty, webhooks), dashboard history and",
    "the quarantine lane run on your machines and CI. Your code never leaves your machine."].join("\n") + "\n";
  const n = (x) => (x === Infinity ? "unlimited" : x.toLocaleString("en-US"));
  const L = [`Plan: ${p.label}${p.org ? ` (${p.org})` : ""}${p.exp ? `, valid until ${p.exp.slice(0, 10)}` : ""}${p.problem ? `\n  licence not used: ${p.problem}` : ""}`, "",
    "Always included, on every plan: the engine on your machines and CI, unlimited (hunt, replay, explain, verify-fix,",
    "flaky, record, gallery, atlas lookup, MCP, exhumo ui). Your code never leaves your machine.", "",
    `This plan: results to ${p.outputs.join(", ")}; dashboard history ${p.historyDays} days; hosted search ${n(p.hostedSeedMinutes)} seed-minutes a month (when hosted search opens)${p.quarantine ? `; quarantine lane: ${n(p.quarantine.repos)} repositor${p.quarantine.repos === 1 ? "y" : "ies"}, ${n(p.quarantine.seedsPerDay)} seeds a day` : ""}${p.features.length ? `; ${p.features.map((f) => f.replace(".", " ")).join(", ")}` : ""}.`];
  const next = ORDER.slice(rank(p.id) + 1).map((id) => PLANS[id]);
  for (const q of next) {
    const adds = Object.entries(FEATURES).filter(([k, f]) => f.plan === q.id || (q.id === "team" && k.startsWith("notify.") && !p.outputs.includes(k.slice(7)))).filter(([k]) => !allows(p, k)).map(([, f]) => f.what);
    L.push("", `${q.label} (${q.price}) adds:`, ...[...new Set(adds)].map((a) => `  - ${a}`));
  }
  L.push("", p.licensed ? `Licence: ${p.source}` : `Plans in full: ${PRICING_URL} in the package. Activate a licence: exhumo plan --activate <licence> (stored in ${licensePath()}, never in the repo).`);
  return L.join("\n") + "\n";
}
