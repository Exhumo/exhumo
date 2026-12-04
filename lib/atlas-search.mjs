// Crash Atlas search, Node side: load the public index (and, on the team plan, the team's private atlas), take any
// input a developer or a CI job has (pasted trace, log, go test -json, JUnit, Sentry/Datadog/New Relic payload),
// and render the answer where it is needed: terminal text, JSON, the agent format, a GitHub Actions annotation,
// a PR comment (Markdown) or a Slack message.
//
// Plans (lib/plan.mjs, no billing here): Free = the public atlas, everywhere (page, CLI, MCP, CI). Team / Business =
// also the team's private atlas (families learned from its own CI, embargoed bugs), alerts when a new crash matches a
// known family, and a local search history. On Free, --team is a notice, never an error.
//
// Embargo: private (team) families are never printed in a shareable output (markdown, github, slack): those show
// "a private team family matches" with no id, title or frames. Shipped files (site, page index) never contain them.
import { readFileSync, existsSync, appendFileSync, mkdirSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { buildIndex, search, reproduceCommands, captureSteps, SEARCH_FORMAT } from "./atlas-search-core.mjs";
import { causeOf, proofOf, UI } from "./atlas-search-text.mjs";

export const PUBLIC_DIR = fileURLToPath(new URL("../atlas/public", import.meta.url));
export const teamDir = (env = process.env) => join(env.EXHUMO_HOME || join(env.HOME || ".", ".exhumo"), "atlas-team");
export const readFamilies = (dir) => { const f = join(dir, "families.jsonl"); return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []; };

let PUB = null;
export function publicIndex(dir = PUBLIC_DIR) {
  if (PUB && PUB.dir === dir) return PUB.index;
  const index = buildIndex(readFamilies(dir), { source: "atlas/public" });
  PUB = { dir, index }; return index;
}

// ---------------------------------------------------------------- plan
// The plan in force comes from lib/plan.mjs (an offline-verified licence; Free without one). The team atlas, alerts and
// history are the "atlas.team" feature (Team and Business). `plan` is injectable for tests only (not a CLI flag).
export async function planOf({ plan } = {}) {
  const P = await import("./plan.mjs");
  const p = plan || P.currentPlan();
  const team = P.allows(p, "atlas.team");
  return { tier: p.id, team, features: team ? ["public atlas", "team atlas", "alerts", "history"] : ["public atlas"], upsell: team ? null : P.upsell("atlas.team", p, { done: "Searched the public atlas." }).text };
}

// ---------------------------------------------------------------- input
/** any input -> the text the engine reads. JSON / XML payloads go through the incident importers. */
export async function inputText(raw, { format } = {}) {
  const t = String(raw ?? ""); const s = t.trimStart();
  if (format === "text" || !(s.startsWith("{") || s.startsWith("<"))) return { text: t, from: "text" };
  try {
    const { ingestText } = await import("./integrations/in/index.mjs");
    const { atlasText } = await import("./integrations/incident.mjs");
    const r = ingestText(t, format && format !== "auto" ? { format } : {});
    if (r.format === "log" || !r.incidents?.length) return { text: t, from: "text" };
    return { text: r.incidents.map(atlasText).join("\n\n"), from: r.format, incidents: r.incidents.length };
  } catch { return { text: t, from: "text" }; }
}

// ---------------------------------------------------------------- search
/**
 * searchText(text, { k, team, publicDir, teamDirPath }) -> result (exhumo-atlas-search/1). With team (team plan), the
 * team's private families are searched too and marked private: true.
 */
export function searchText(text, { k = 5, team = false, publicDir = PUBLIC_DIR, teamDirPath = teamDir() } = {}) {
  const r = search(publicIndex(publicDir), text, { k });
  r.scope = "public";
  if (team && existsSync(join(teamDirPath, "families.jsonl"))) {
    const ti = buildIndex(readFamilies(teamDirPath), { source: "team", privateOk: true });
    const t = search(ti, text, { k });
    for (const m of t.matches) m.private = true;
    const all = [...r.matches, ...t.matches].sort((a, b) => b.score - a.score).slice(0, k);
    r.matches = all; r.scope = "public+team";
    if (all[0] && all[0] === t.matches[0]) { r.verdict = t.verdict; r.confidence = t.confidence; }
    r.atlas.team = ti.n;
  }
  r.capture = r.verdict === "known" ? null : captureSteps({ tests: r.query.tests });
  return r;
}

/** a compact JSON document (CLI --json, MCP json): no raw family records */
export function toDoc(r, { lang = "en" } = {}) {
  return {
    engine: SEARCH_FORMAT, scope: r.scope, verdict: r.verdict, confidence: r.confidence, ms: r.ms, atlas: r.atlas, query: r.query,
    matches: r.matches.map((m) => {
      const f = m.family; const rc = reproduceCommands(f);
      return { family: m.id, private: !!m.private, visibility: f.vis || "public", score: m.score, verdict: m.verdict, why: m.why, version_check: m.versionCheck || null,
        title: f.t, status: f.st, library: f.lib || null, affected: f.aff, fix: f.fix || null, introduced: f.intro || null, issue: f.issue || null,
        cause: causeOf(f, lang), evidence: proofOf(f, lang).map((p) => p.text), reproduce: rc, siblings: f.sib || [], page: f.vis ? null : `families/${f.slug}.html` };
    }),
    capture: r.capture,
  };
}

// ---------------------------------------------------------------- renderers
const affLine = (f, u) => { const a = f.aff || {}; const p = []; if (a.firstBad) p.push(`${u.firstBad} ${a.firstBad}`); if (a.lastBad || a.lastBadSeen) p.push(`${u.lastBad} ${a.lastBad || a.lastBadSeen}`); if (a.firstFixed || a.firstFixedTested) p.push(`${u.firstFixed} ${a.firstFixed || a.firstFixedTested}`); return p.join(", ") || u.unknown; };
const fixLine = (f) => (f.fix ? [f.fix.ref, f.fix.commit && !String(f.fix.ref || "").includes(f.fix.commit) ? `commit ${f.fix.commit}` : null].filter(Boolean).join(", ") : null);

export function toText(r, { lang = "en" } = {}) {
  const u = UI[lang]; const t = r.matches[0]; const L = [];
  const head = r.verdict === "known" ? u.known : r.verdict === "related" ? u.related : u.new;
  L.push(`${head.toUpperCase()}  (confidence ${r.confidence.toFixed(2)}, ${r.ms} ms, ${r.atlas.families} public families${r.atlas.team ? ` + ${r.atlas.team} team` : ""})`);
  if (r.query.notes?.length) L.push(`  read as: ${r.query.lang}${r.query.crashType ? ` / ${r.query.crashType}` : ""}; ${r.query.notes.join("; ")}`);
  if (t && r.verdict !== "new") {
    const f = t.family;
    L.push("", `${t.private ? "[PRIVATE team family: do not share] " : ""}${t.id}: ${f.t}`);
    L.push(`  ${u.cause}: ${causeOf(f, lang)}`);
    if (f.lib) L.push(`  ${u.affected}: ${f.lib}: ${affLine(f, u)}`);
    if (fixLine(f)) L.push(`  ${u.fix}: ${fixLine(f)}`);
    if (f.issue?.url) L.push(`  ${u.issue}: ${f.issue.url}`);
    const pr = proofOf(f, lang); if (pr.length) L.push(`  ${u.proof}: ${pr.map((p) => p.text).join("; ")}`);
    const rc = reproduceCommands(f);
    if (rc.gallery) L.push(`  ${u.reproduce}: ${rc.gallery}`);
    if (rc.replay) L.push(`  ${rc.gallery ? "  or:" : `${u.reproduce}:`} ${rc.replay}${rc.digest ? `   (image ${rc.digest.slice(0, 23)}…)` : ""}`);
    L.push(`  on your code: ${rc.hunt}`);
    if (t.why?.length) L.push(`  ${u.why}: ${t.why.join("; ")}`);
  }
  if (r.verdict !== "known") { L.push("", `${u.capture}:`); for (const c of r.capture || []) L.push(`  ${c}`); }
  if (r.matches.length > 1 || r.verdict === "new") { L.push("", "candidates:"); for (const m of r.matches.slice(0, 5)) L.push(`  ${m.score.toFixed(3)}  ${m.verdict.padEnd(7)}  ${m.private ? "[private] " : ""}${m.id}`); }
  return L.join("\n");
}

// shareable outputs: private families are reduced to one line without any detail
const shareable = (m) => !m.private;
function mdFamily(m, lang) {
  const f = m.family; const u = UI[lang]; const rc = reproduceCommands(f);
  const L = [`**${f.issue?.url ? `[${m.id}](${f.issue.url})` : m.id}**: ${f.t}`, "", `${causeOf(f, lang)}`, ""];
  if (f.lib) L.push(`- ${u.affected}: \`${f.lib}\` ${affLine(f, u)}`);
  if (fixLine(f)) L.push(`- ${u.fix}: ${fixLine(f)}`);
  const pr = proofOf(f, lang); if (pr.length) L.push(`- ${u.proof}: ${pr.map((p) => p.text).join("; ")}`);
  if (m.versionCheck) L.push(`- ${u.yourVersion}: \`${m.versionCheck.module} ${m.versionCheck.yours}\` (${m.versionCheck.status})`);
  L.push("", "```sh", ...(rc.gallery ? [rc.gallery] : []), ...(rc.replay ? [rc.replay] : []), "```");
  return L.join("\n");
}
export function toMarkdown(r, { lang = "en" } = {}) {
  const u = UI[lang]; const t = r.matches[0];
  const L = [`### Exhumo Crash Atlas: ${r.verdict === "known" ? u.known : r.verdict === "related" ? u.related : u.new} (confidence ${r.confidence.toFixed(2)})`, ""];
  if (t && r.verdict !== "new") {
    if (shareable(t)) L.push(mdFamily(t, lang)); else L.push("A private team family matches. Details stay in the team atlas: run `exhumo atlas search --team` locally.");
  } else { L.push(u.newLead, "", "```sh", ...(r.capture || []), "```"); }
  L.push("", `<sub>Matched offline against ${r.atlas.families} public families; the trace was not uploaded anywhere.</sub>`);
  return L.join("\n");
}
const ghEsc = (s) => String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
export function toGithub(r, { lang = "en", file = null } = {}) {
  const t = r.matches[0]; const loc = file ? ` file=${file},` : "";
  if (r.verdict === "known" && t) {
    if (!shareable(t)) return `::warning${loc ? loc.replace(/,$/, "") : ""} title=Exhumo: known crash (private team family)::A private team family matches this failure. Run exhumo atlas search --team locally for details.`;
    const f = t.family; const fx = f.aff?.firstFixed || f.aff?.firstFixedTested;
    const title = `Exhumo: known crash ${t.id}${fx ? `, fixed in ${fx}` : ""}`;
    return `::error${loc ? loc.replace(/,$/, "") : ""} title=${ghEsc(title)}::${ghEsc(`${f.t}\n${causeOf(f, lang)}\n${fixLine(f) ? `Fix: ${fixLine(f)}\n` : ""}${reproduceCommands(f).gallery || reproduceCommands(f).replay || ""}`)}`;
  }
  if (r.verdict === "related" && t && shareable(t)) return `::notice title=${ghEsc(`Exhumo: looks related to ${t.id} (not confirmed)`)}::${ghEsc(`${t.family.t}\nConfirm with: ${(r.capture || [])[0]}`)}`;
  return `::notice title=Exhumo: new crash family::${ghEsc(`Not in the public Crash Atlas. Capture it: ${(r.capture || [])[0]}`)}`;
}
export function toSlack(r, { lang = "en" } = {}) {
  const t = r.matches[0]; const u = UI[lang];
  const text = r.verdict === "known" && t ? (shareable(t) ? `Known crash *${t.id}*${t.family.aff?.firstFixed ? `, fixed in ${t.family.aff.firstFixed}` : ""}: ${t.family.t}` : "Known crash: a private team family matches (see the team atlas)") : r.verdict === "related" && t && shareable(t) ? `Looks related to *${t.id}* (not confirmed)` : "New crash family: not in the public Crash Atlas";
  const blocks = [{ type: "section", text: { type: "mrkdwn", text } }];
  if (t && r.verdict !== "new" && shareable(t)) blocks.push({ type: "section", text: { type: "mrkdwn", text: `${causeOf(t.family, lang)}\n${proofOf(t.family, lang).map((p) => `• ${p.text}`).join("\n")}` } }, { type: "context", elements: [{ type: "mrkdwn", text: `\`${reproduceCommands(t.family).gallery || reproduceCommands(t.family).replay || reproduceCommands(t.family).hunt}\`` }] });
  else blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `\`${(r.capture || [])[0] || ""}\`` }] });
  return { text, blocks };
}

// ---------------------------------------------------------------- agent format sections (lib/agent.mjs renders them)
const safe = (s) => (typeof s === "string" && /^[\w.\/*()\[\]@+,~:#=-]{1,200}$/.test(s) ? s : null);
export function searchSections(doc) {
  const t = doc.matches?.[0]; const known = doc.verdict === "known";
  const rp = t?.reproduce || {};
  const repro = known ? rp.gallery || rp.replay || "none" : "none";
  return {
    verdict: known ? `KNOWN FAMILY: ${safe(t.family) || "?"}${t.private ? " (PRIVATE team family: do not share)" : ""} (confidence ${doc.confidence.toFixed(2)}): ${t.title}` : doc.verdict === "related" ? `RELATED, NOT CONFIRMED: nearest ${safe(t?.family) || "?"} (confidence ${doc.confidence.toFixed(2)})` : "NEW FAMILY: no public family matches",
    repro: repro === "none" ? "none" : `${repro} --format agent`.replace(/ -- (.*) --format agent$/, " --format agent -- $1"),
    fingerprint: known && t.reproduce?.replay ? [`family=${safe(t.family)}`, ...(t.reproduce.digest ? [`image=${t.reproduce.digest.slice(0, 23)}`] : [])].join(" ") : t ? `family=${safe(t.family) || "?"}` : "none",
    rootCause: known ? `${t.cause}${t.library ? ` Affected: ${t.library} ${Object.entries(t.affected || {}).map(([a, b]) => `${a}=${b}`).join(" ")}.` : ""}${t.fix ? ` Fix: ${[t.fix.ref, t.fix.commit].filter(Boolean).join(", ")}.` : ""}` : "not computed (new family: hunt it)",
    evidence: [...(doc.query?.message ? [`query: ${doc.query.message}`] : []), ...(doc.query?.frames || []).slice(0, 4)],
    next: known ? (t.reproduce?.hunt ? `${t.reproduce.hunt.replace(/ -- /, " --format agent -- ")}` : "none") : `${(doc.capture || [])[0] || "exhumo hunt <target> --seeds 1..50"} --format agent`.replace(/^(exhumo flaky [^-]*?)(-- .*) --format agent$/, "$1--format agent $2"),
    confidence: `${doc.confidence.toFixed(2)} (${doc.verdict}); ${t ? (t.evidence || []).join("; ") || "no engine evidence" : "no candidate"}; ${doc.ms} ms, offline, no engine run`,
    limits: `A match on normalized function names and crash type, not a reproduction: confirm with the replay or a hunt on your build.${doc.scope === "public+team" ? " Team families are private: never paste them into public issues." : ""}`,
  };
}

// ---------------------------------------------------------------- team plan: history and alerts (local files)
export function recordHistory(r, { root = process.cwd(), text = "" } = {}) {
  const dir = join(root, ".exhumo"); mkdirSync(dir, { recursive: true });
  const e = { ts: new Date().toISOString(), verdict: r.verdict, family: r.matches[0]?.id || null, confidence: r.confidence, query: createHash("sha256").update(text).digest("hex").slice(0, 16) };
  appendFileSync(join(dir, "atlas-history.jsonl"), JSON.stringify(e) + "\n");
  let alert = null;
  if (r.verdict === "known") { alert = { ...e, title: r.matches[0].family.t, private: !!r.matches[0].private }; appendFileSync(join(dir, "atlas-alerts.jsonl"), JSON.stringify(alert) + "\n"); }
  return { history: join(dir, "atlas-history.jsonl"), alert };
}
