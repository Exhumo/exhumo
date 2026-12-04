// Certificates and plans (lib/plan.mjs: Free / Team / Business from a signed licence; no billing). What a plan changes
// for `exhumo certify` and `exhumo check-cert`; it never changes what a certificate says or how it is checked.
//
//   Free      certificates for public repositories (certifyGate: on a private or unknown repository the fix is still
//             verified and the certificate saved locally, marked as needing Team, with no PR comment or badge);
//             up to 60 buggy seeds and 200 fresh fixed seeds; 95% confidence.
//   Team      + private repositories, budgets up to 2000 / 5000 seeds, 99% and 99.9% confidence.
//   Business  + certificate history (audit log: .exhumo/certs/history.jsonl, append-only, each entry chained to the
//             previous one) and merge policies (`check-cert --policy`: "no merge of a flake fix without a proof").
// Limits never break a command: a larger budget or confidence than the plan has is brought down to the plan's, and the
// result says so (an upsell notice), like every gated part of exhumo.
import { existsSync, readFileSync, appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { currentPlan, certifyGate, allows, upsell } from "./plan.mjs";
import { parseYaml } from "./integrations/yaml.mjs";

export const BUDGETS = {
  open: { maxBuggySeeds: 2000, maxFresh: 5000, confidences: [0.95, 0.99, 0.999] },
  free: { maxBuggySeeds: 60, maxFresh: 200, confidences: [0.95] },
  team: { maxBuggySeeds: 2000, maxFresh: 5000, confidences: [0.95, 0.99, 0.999] },
  business: { maxBuggySeeds: 2000, maxFresh: 5000, confidences: [0.95, 0.99, 0.999] },
};

function config(o, root) {
  let c = {}; const f = join(root, ".exhumo", "config.yml");
  if (existsSync(f)) { try { c = parseYaml(readFileSync(f, "utf8")) || {}; } catch {} }
  const v = o.visibility || process.env.EXHUMO_REPO_VISIBILITY;
  if (v) { if (!["public", "private"].includes(v)) throw new Error(`--visibility must be public or private (not ${v})`); c = { ...c, repo: { ...(c.repo || {}), visibility: v } }; }
  return c;
}
/**
 * -> { plan, visibility, gated (upsell or null), confidence, maxFresh, maxBuggySeeds, notices[] }
 * o: CLI options (--confidence, --max-fresh, --visibility); plan: for tests (default: the licence in force)
 */
export function gate(o, { env = process.env, root = process.cwd(), plan = currentPlan({ env }) } = {}) {
  const B = BUDGETS[plan.id] || BUDGETS.free; const notices = [];
  const g = certifyGate({ env, config: config(o, root), plan, root });
  let confidence = o.confidence !== undefined ? +o.confidence : 0.95;
  if (![0.95, 0.99, 0.999].includes(confidence)) throw new Error(`--confidence must be 0.95, 0.99 or 0.999 (not ${o.confidence})`);
  if (!B.confidences.includes(confidence)) { notices.push(`${+(confidence * 100).toFixed(1)}% confidence needs Team (exhumo plan): this certificate uses 95%`); confidence = 0.95; }
  const maxFresh = Math.min(+(o["max-fresh"] ?? (confidence > 0.95 ? 1000 : 200)), B.maxFresh);
  if (o["max-fresh"] !== undefined && +o["max-fresh"] > B.maxFresh) notices.push(`--max-fresh ${o["max-fresh"]}: the ${plan.label} plan runs up to ${B.maxFresh} fresh seeds (Team: ${BUDGETS.team.maxFresh})`);
  return { plan: plan.id, planLabel: plan.label, visibility: g.visibility, gated: g.ok ? null : { needs: g.needs, text: g.text, hint: g.hint || null }, confidence, maxFresh, maxBuggySeeds: B.maxBuggySeeds, notices,
    allowsHistory: allows(plan, "audit"), allowsPolicy: allows(plan, "policy.org"), planObj: plan };
}
/** a seed list cut to the plan's budget (with a notice), never an error */
export function capSeeds(list, G, what) {
  const max = what === "fresh" ? G.maxFresh : G.maxBuggySeeds;
  if (list.length <= max) return list;
  G.notices.push(`${list.length} ${what} seeds: the ${G.planLabel} plan runs up to ${max} (Team: ${BUDGETS.team[what === "fresh" ? "maxFresh" : "maxBuggySeeds"]}); this certificate uses the first ${max}`);
  return list.slice(0, max);
}
export const policyUpsell = (plan) => upsell("policy.org", plan, { done: "The certificate was checked." });

// ---------------------------------------------------------------- history (Business: audit log), hash-chained
export function appendHistory(cert, file, { root = process.cwd() } = {}) {
  const dir = join(root, ".exhumo", "certs"); mkdirSync(dir, { recursive: true }); const f = join(dir, "history.jsonl");
  const lines = existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean) : [];
  const prev = lines.length ? JSON.parse(lines.at(-1)).entry : null;
  const e = { id: cert.id, created: cert.created, level: cert.claim.level, repo: cert.subject?.repo || null, buggy: cert.subject?.buggy?.commit || null, fixed: cert.subject?.fixed?.commit || null, test: cert.subject?.test || null,
    buggyRuns: `${cert.claim.buggyFail}/${cert.claim.buggyRuns}`, fixedRuns: `${cert.claim.fixedFail}/${cert.claim.fixedRuns}`, confidence: cert.claim.confidence, signer: cert.signature?.keyId || null, file, prev };
  const entry = `sha256:${createHash("sha256").update(JSON.stringify(e)).digest("hex")}`;
  appendFileSync(f, JSON.stringify({ ...e, entry }) + "\n");
  return { file: f, entry, count: lines.length + 1 };
}
/** -> { ok, entries, problems[] }: every line's hash and its link to the previous line */
export function verifyHistory(f) {
  const P = []; const L = existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean) : []; let prev = null;
  L.forEach((l, i) => { const { entry, ...e } = JSON.parse(l); const h = `sha256:${createHash("sha256").update(JSON.stringify(e)).digest("hex")}`; if (h !== entry) P.push(`line ${i + 1}: modified`); if (e.prev !== prev) P.push(`line ${i + 1}: chain broken`); prev = entry; });
  return { ok: !P.length, entries: L.length, problems: P };
}

// ---------------------------------------------------------------- policies (Business): merge gates
// policy file (JSON): { "require_level": "fixed", "min_confidence": 0.99, "min_fixed_runs": 100, "max_rate_upper": 0.05,
//   "require_signer": "ed25519:<16 hex>", "require_full_check": true, "require_commit": "<sha of the PR head>" }
export function applyPolicy(cert, check, policy) {
  const P = []; const c = cert.claim || {};
  if (policy.require_level && c.level !== policy.require_level) P.push(`level ${c.level}, the policy requires ${policy.require_level}`);
  if (policy.min_confidence && !(c.confidence >= policy.min_confidence)) P.push(`confidence ${c.confidence} < ${policy.min_confidence}`);
  if (policy.min_fixed_runs && !(c.fixedRuns >= policy.min_fixed_runs)) P.push(`${c.fixedRuns} fixed runs < ${policy.min_fixed_runs}`);
  if (policy.max_rate_upper && !(c.fixedRateUpper <= policy.max_rate_upper)) P.push(`fixed rate bound ${c.fixedRateUpper} > ${policy.max_rate_upper}`);
  if (policy.require_signer && cert.signature?.keyId !== policy.require_signer) P.push(`signer ${cert.signature?.keyId || "none"}, the policy requires ${policy.require_signer}`);
  if (policy.require_full_check && !check.all) P.push("the policy requires check-cert --all");
  if (policy.require_commit && cert.subject?.fixed?.commit !== policy.require_commit) P.push(`the certificate is for fixed commit ${cert.subject?.fixed?.commit || "none"}, not ${policy.require_commit}`);
  if (check.verdict !== "verified") P.push(`check-cert verdict ${check.verdict}`);
  return { ok: !P.length, problems: P };
}
