// exhumo atlas build-site: a fully static, client-side Crash Atlas.
//   index.html            the search page: engine + compact index inline, no network (CSP connect-src 'none')
//   atlas-index.json      the same index, for other front-ends
//   families/<slug>.html  one page per PUBLIC family (EN), fr/familles/<slug>.html (FR), with hreflang alternates
//   families/index.html, fr/familles/index.html, sitemap.xml, robots.txt, favicon.svg
//   replay/               with --capsules <dir>: the share viewer once, and replay/capsules/<family>.capsule for each
//                         family whose canonical capsule (exhumo.capsule/2, same run id) is in <dir>; its pages link
//                         "Replay in your browser" (replay/index.html?capsule=capsules/<file>)
// Only visibility === "public" families are read into the index; then every output file is scanned for the team
// atlas's private families (ids, titles, frame names, modules that the public atlas does not contain): any hit fails
// the build and nothing is left in the output directory.
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { gzipSync } from "node:zlib";
import { buildIndex, reproduceCommands } from "../lib/atlas-search-core.mjs";
import { causeOf, proofOf, UI, CLASS_TEXT } from "../lib/atlas-search-text.mjs";
import { readFamilies, PUBLIC_DIR } from "../lib/atlas-search.mjs";
import { bundleEngine } from "./bundle.mjs";

const here = (f) => new URL(f, import.meta.url);
const read = (f) => readFileSync(here(f), "utf8");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const jsonScript = (o) => JSON.stringify(o).replace(/</g, "\\u003c");
export const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'";
const ICON = `<svg viewBox="0 0 32 32" aria-hidden="true"><g fill="currentColor"><rect x="2" y="2" width="28" height="4" rx="1.4"/><rect x="2" y="10" width="8" height="4" rx="1.4"/><rect x="22" y="10" width="8" height="4" rx="1.4"/><rect x="2" y="18" width="6" height="4" rx="1.4"/><rect x="24" y="18" width="6" height="4" rx="1.4"/></g><rect x="2" y="26" width="28" height="4" rx="1.4" fill="var(--blue)"/><circle cx="16" cy="16" r="5" fill="var(--red)"/></svg>`;
const FAVICON = read("favicon.svg");
const FAVURI = `data:image/svg+xml,${encodeURIComponent(FAVICON)}`;

// examples are public issue excerpts: home directories are scrubbed anyway
const scrub = (t) => t.replace(/([\/\\](?:Users|home)[\/\\])[^\/\\\s]+/g, "$1me");
export function examples() { return JSON.parse(read("examples.json")).map((e) => ({ ...e, text: scrub(e.text) })); }
export function metrics() { try { return JSON.parse(read("metrics.json")); } catch { return null; } }

// ---------------------------------------------------------------- the search page
export function searchPage(index, { mode = "site", csp = mode === "site", title = "Exhumo Crash Atlas" } = {}) {
  const mx = metrics();
  const pct = (x) => (x == null ? "n/a" : `${Math.round(x * 100)}%`);
  return `<!DOCTYPE html>
<html lang="en" data-mode="${mode}"><head><meta charset="utf-8">
${csp ? `<meta http-equiv="Content-Security-Policy" content="${CSP}">\n` : ""}<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="Paste a Go panic, goroutine dump or data race report: find out if it is a known, reproduced bug, its cause, affected versions, fix and replay command. Runs entirely in your browser.">
<meta name="referrer" content="no-referrer">
<link rel="icon" href="${FAVURI}">
<style>${read("page.css")}</style></head><body>
<header class="band"><div class="wrap">
<div class="top"><a class="brand" href="${mode === "site" ? "index.html" : "#"}">${ICON}<span>exhumo</span></a>
<div class="lang" role="group" aria-label="Language"><button type="button" data-lang="en" aria-pressed="true">EN</button><button type="button" data-lang="fr" aria-pressed="false">FR</button></div></div>
<h1 data-t="title" style="margin-top:22px">Is this crash a known bug?</h1>
<p class="lead" data-t="lead">Paste a Go panic, a goroutine dump, a data race report or a failing test.</p>
<div class="privacy"><svg class="lock" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg><span data-t="privacy"><b>Your trace never leaves this page.</b></span></div>
</div></header>
<main class="band" style="padding-top:12px"><div class="wrap">
<div class="grid">
<section class="panel" aria-labelledby="pl"><label id="pl" for="trace" data-t="paste">Your stack trace</label>
<textarea id="trace" spellcheck="false" autocomplete="off" autocapitalize="off"></textarea>
<div class="row"><button type="button" id="clear" data-t="clear">Clear</button></div>
<p class="hint" data-t="examples">Real examples from public issues:</p><div class="row" id="exs"></div></section>
<section id="result" class="card k-empty" aria-live="polite"><div class="empty">Loading the atlas…</div></section>
</div>
<div class="stats"><div><b id="sFam">${index.n}</b><span data-t="sFam">public families</span></div><div><b>${mx ? pct(mx.heldout.precision) : "n/a"}</b><span data-t="sP">precision on real issue traces</span></div><div><b>${mx ? pct(mx.heldout.recall) : "n/a"}</b><span data-t="sR">recall on real issue traces</span></div><div><b>${mx ? `~${mx.heldout.msPerQuery} ms` : "n/a"}</b><span data-t="sMs">per search, in your browser</span></div></div>
${mx ? `<p class="hint" style="margin-top:8px">n = ${mx.heldout.n} traces from public GitHub issues (${mx.heldout.positives} of them are the issues of atlas families, ${mx.heldout.n - mx.heldout.positives} are other bugs, ${mx.heldout.nearMiss} with the same library and crash type); ${mx.heldout.wrongFamily} wrong family. ${esc(mx.note || "")}</p>` : ""}
<div class="how"><div><h3 data-t="howT1">Function names, not line numbers</h3><p data-t="howP1"></p></div><div><h3 data-t="howT2">Precision first</h3><p data-t="howP2"></p></div><div><h3 data-t="howT3">Every family was reproduced</h3><p data-t="howP3"></p></div></div>
</div></main>
<footer class="band"><div class="wrap"><span data-t="foot">Exhumo Crash Atlas.</span>${mode === "site" ? ` <a href="families/index.html">All families</a> · <a href="fr/familles/index.html">Toutes les familles</a>` : ""}</div></footer>
<script type="application/json" id="atlas-index">${jsonScript(index)}</script>
<script type="application/json" id="atlas-examples">${jsonScript(examples())}</script>
<script>${bundleEngine()}</script>
<script>${read("app.js")}</script>
</body></html>
`;
}

// ---------------------------------------------------------------- family pages
const SEO = {
  en: { dir: "families", home: "../index.html", other: "fr", sym: "Symptoms", sig: "Stack signature (function names, innermost first)", ver: "Affected versions", rel: "Related families", search: "Paste your own trace", list: "All public families", listT: "Crash Atlas: all public families", type: "Crash type", msg: "Message", tests: "Failing test", none: "not pinned", benchmark: "Benchmark bug (GoBench / GoKer): a minimal program extracted from a real bug in", status: "Status", replayT: "Replay in your browser", replayS: "The real program, replayed in this browser with the recorded schedule and checked bit for bit against the recorded run (Chrome or Edge 137+).", capsule: "Capsule" },
  fr: { dir: "fr/familles", home: "../../index.html", other: "en", sym: "Symptômes", sig: "Signature de pile (noms de fonctions, la plus interne d'abord)", ver: "Versions touchées", rel: "Familles liées", search: "Collez votre propre trace", list: "Toutes les familles publiques", listT: "Crash Atlas : toutes les familles publiques", type: "Type de plantage", msg: "Message", tests: "Test en échec", none: "non déterminé", benchmark: "Bug de banc d'essai (GoBench / GoKer) : un programme minimal extrait d'un vrai bug de", status: "Statut", replayT: "Rejouer dans votre navigateur", replayS: "Le vrai programme, rejoué dans ce navigateur avec le minutage enregistré et vérifié octet pour octet par rapport à l'exécution enregistrée (Chrome ou Edge 137+).", capsule: "Capsule" },
};
const kindName = (f) => { const m = f.sigs.map((s) => s.m).find(Boolean) || ""; for (const [k] of Object.entries(CLASS_TEXT)) if (k !== "custom" && new RegExp(k.replace(/-/g, "."), "i").test(m)) return k; return null; };
function familyPage(f, index, lang, base, replays = {}) {
  const s = SEO[lang]; const u = UI[lang]; const rc = reproduceCommands(f);
  const pr = proofOf(f, lang); const msg = f.sigs.map((x) => x.m).find(Boolean) || "";
  const chain = (f.sigs.find((x) => x.g?.length)?.g || []).map((g) => `${g[0] ? `[${g[0]}] ` : ""}${g.slice(1).join(" ← ")}`);
  const tests = [...new Set(f.sigs.flatMap((x) => x.t || []))];
  const a = f.aff || {}; const affs = [[u.firstBad, a.firstBad], [u.lastBad, a.lastBad || a.lastBadSeen], [u.firstFixed, a.firstFixed || a.firstFixedTested]].filter(([, v]) => v);
  const cause = causeOf(f, lang);
  const title = `${f.t}`.slice(0, 120);
  const desc = `${cause}`.slice(0, 155);
  const self = `${s.dir}/${f.slug}.html`; const otherDir = SEO[s.other].dir;
  const up = lang === "en" ? "../" : "../../";
  const sib = (f.sib || []).filter((x) => index.fams.some((g) => g.id === x.id));
  const ld = { "@context": "https://schema.org", "@type": "TechArticle", headline: title, description: desc, inLanguage: lang, about: f.lib || undefined, isPartOf: { "@type": "WebSite", name: "Exhumo Crash Atlas" } };
  return `<!DOCTYPE html>
<html lang="${lang}" data-mode="site"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} | Exhumo Crash Atlas</title>
<meta name="description" content="${esc(desc)}">
<meta name="referrer" content="no-referrer">
${base ? `<link rel="canonical" href="${esc(base + self)}">\n<link rel="alternate" hreflang="${lang}" href="${esc(base + self)}">\n<link rel="alternate" hreflang="${s.other}" href="${esc(base + otherDir + "/" + f.slug + ".html")}">\n` : ""}<link rel="icon" href="${FAVURI}">
<script type="application/ld+json">${jsonScript(ld)}</script>
<style>${read("page.css")}.doc{max-width:860px}.doc section{margin-top:26px}.doc h2{margin-bottom:10px}.chain{font-size:13.5px;padding:10px 12px;background:var(--stone);border-radius:8px;white-space:pre-wrap;overflow-wrap:anywhere}</style></head><body>
<header class="band"><div class="wrap"><div class="top"><a class="brand" href="${up}index.html">${ICON}<span>exhumo</span></a><div class="lang"><a href="${up}${otherDir}/${f.slug}.html" hreflang="${s.other}">${s.other.toUpperCase()}</a></div></div></div></header>
<main class="band" style="padding-top:8px"><article class="wrap doc">
<p class="hint"><a href="index.html">${s.list}</a></p>
<h1>${esc(f.t)}</h1>
${pr.length ? `<ul class="badges" style="margin-top:14px">${pr.map((p) => `<li class="${p.k === "upstream" ? "up" : ""}">${esc(p.text)}</li>`).join("")}</ul>` : ""}
<section><h2>${u.cause}</h2><p>${esc(cause)}</p>${f.note ? `<p class="hint">${esc(f.note)}</p>` : ""}${f.st === "benchmark" && f.up ? `<p class="hint">${s.benchmark} ${esc(f.up)}.</p>` : ""}</section>
<section><h2>${s.sym}</h2><dl class="facts">${kindName(f) ? `<dt>${s.type}</dt><dd>${esc(CLASS_TEXT[kindName(f)][lang])}</dd>` : ""}${msg ? `<dt>${s.msg}</dt><dd><code>${esc(msg)}</code></dd>` : ""}${tests.length ? `<dt>${s.tests}</dt><dd>${tests.map((t) => `<code>${esc(t)}</code>`).join(", ")}</dd>` : ""}<dt>${s.status}</dt><dd>${esc(f.st)}</dd></dl>
${chain.length ? `<p class="hint" style="margin-top:12px">${s.sig}</p><pre class="chain">${esc(chain.join("\n"))}</pre>` : ""}</section>
<section><h2>${s.ver}</h2><dl class="facts">${f.lib ? `<dt>module</dt><dd><code>${esc(f.lib)}</code></dd>` : ""}${affs.length ? affs.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("") : `<dt>${u.affected}</dt><dd>${s.none}</dd>`}</dl></section>
${f.fix || f.intro ? `<section><h2>${u.fix}</h2><dl class="facts">${f.fix ? `<dt>${u.fix}</dt><dd>${esc([f.fix.ref, f.fix.commit].filter(Boolean).join(", "))}</dd>` : ""}${f.intro ? `<dt>introduced</dt><dd>${esc([f.intro.ref, f.intro.commit].filter(Boolean).join(", "))}</dd>` : ""}${f.issue?.url ? `<dt>${u.issue}</dt><dd><a href="${esc(f.issue.url)}" rel="nofollow">${esc(f.issue.ref || f.issue.url)}</a></dd>` : ""}</dl></section>` : ""}
${replays[f.id] ? `<section><h2>${s.replayT}</h2><p><a class="replay" href="${up}replay/index.html?capsule=${encodeURIComponent(replays[f.id])}">${s.replayT} →</a></p><p class="hint">${s.replayS} ${s.capsule} <code>${esc(f.repro.capsule.id.slice(0, 19))}</code></p></section>` : f.repro?.capsule?.url ? `<section><h2>${s.replayT}</h2><p><a class="replay" href="${esc(f.repro.capsule.url)}" rel="nofollow">${s.replayT} →</a></p></section>` : ""}
<section><h2>${u.reproduce}</h2>${[rc.gallery, rc.replay, rc.capsule, rc.hunt].filter(Boolean).map((c) => `<div class="cmd" style="margin-top:8px"><pre>${esc(c)}</pre></div>`).join("")}${rc.digest ? `<p class="hint">image ${esc(rc.digest)}</p>` : ""}</section>
${sib.length ? `<section><h2>${s.rel}</h2><ul>${sib.map((x) => { const g = index.fams.find((y) => y.id === x.id); return `<li><a href="${esc(g.slug)}.html">${esc(g.t)}</a> <span class="hint">(${esc(x.rel || "")})</span></li>`; }).join("")}</ul></section>` : ""}
<section><p><a href="${up}index.html">${s.search} →</a></p></section>
</article></main>
<footer class="band"><div class="wrap">Exhumo Crash Atlas</div></footer>
</body></html>
`;
}
function listPage(index, lang, base) {
  const s = SEO[lang]; const up = lang === "en" ? "../" : "../../";
  const rows = [...index.fams].sort((a, b) => (a.st === "benchmark") - (b.st === "benchmark") || a.id.localeCompare(b.id));
  return `<!DOCTYPE html>
<html lang="${lang}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(s.listT)}</title><meta name="description" content="${esc(s.listT)}">${base ? `<link rel="canonical" href="${esc(base + s.dir + "/index.html")}">` : ""}<link rel="icon" href="${FAVURI}">
<style>${read("page.css")}.doc li{margin:6px 0}</style></head><body>
<header class="band"><div class="wrap"><div class="top"><a class="brand" href="${up}index.html">${ICON}<span>exhumo</span></a><div class="lang"><a href="${up}${SEO[s.other].dir}/index.html">${s.other.toUpperCase()}</a></div></div><h1 style="margin-top:22px">${esc(s.listT)}</h1></div></header>
<main class="band" style="padding-top:8px"><div class="wrap doc"><p><a href="${up}index.html">${s.search} →</a></p><ul>${rows.map((f) => `<li><a href="${esc(f.slug)}.html">${esc(f.t)}</a> <span class="hint">${esc(f.st)}</span></li>`).join("")}</ul></div></main></body></html>
`;
}

// ---------------------------------------------------------------- leak check
// fail closed: every identifying string of a private family is a canary, even one the public atlas also has (then the
// build stops and a person decides); only these generic frame names are exempt
const GENERIC_OK = new Set(["main.main", "main.main.func", "testing.tRunner"]);
/** strings that identify the team's private families */
export function canaries(teamDirs) {
  const out = new Set();
  for (const d of teamDirs) for (const f of readFamilies(d)) {
    if (f.visibility === "public") continue;
    const L = f.library || {};
    const cand = [f.id, f.title, f.id.replace(/^new:/, ""), L.module, L.fixRef, f.incidentText?.slice(0, 80)];
    for (const s of f.sigs || []) for (const k of [...(s.frames || []), ...(s.goroutines || []).flatMap((g) => g.frames)]) { cand.push(k); const fn = k.split(".").filter((x) => x !== "func").pop(); if (fn && fn.length >= 12) cand.push(fn); }
    for (const c of cand) if (c && c.length >= 6 && !GENERIC_OK.has(c)) out.add(c);
  }
  return [...out];
}
function walk(d) { const r = []; for (const e of readdirSync(d)) { const p = join(d, e); if (statSync(p).isDirectory()) r.push(...walk(p)); else r.push(p); } return r; }
export function scanLeaks(dir, cans, { skip = null } = {}) { const hits = []; for (const p of walk(dir)) { if (skip && skip.test(p.slice(dir.length + 1))) continue; const t = readFileSync(p, "utf8"); for (const c of cans) if (t.includes(c)) hits.push(`${p.slice(dir.length + 1)}: ${c.slice(0, 60)}`); } return hits; }

// ---------------------------------------------------------------- capsules: "replay in your browser"
/** copy each family's canonical capsule found in dir (same run id) and the share viewer once -> { familyId: path } */
async function siteReplays(index, dir, out, log) {
  const { openCapsule, runId } = await import("../lib/capsule.mjs");
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => /\.capsule$/.test(f)) : [];
  const byId = new Map();
  for (const f of files) { try { const c = openCapsule(join(dir, f)); if (c.version === 2 && c.view.image.embedded) byId.set(runId(c.header), join(dir, f)); } catch (e) { log(`build-site: ${f}: ${e.message}`); } }
  const map = {};
  for (const fam of index.fams) {
    const cap = fam.repro?.capsule; if (!cap?.id) continue;
    const src = byId.get(cap.id); if (!src) continue;
    const name = `${fam.slug}.capsule`; const dst = join(out, "replay", "capsules", name);
    mkdirSync(dirname(dst), { recursive: true }); writeFileSync(dst, readFileSync(src)); map[fam.id] = `capsules/${name}`;
  }
  if (Object.keys(map).length) {
    const { writeViewer, VIEWER_PIN } = await import("../lib/share.mjs");
    await VIEWER_PIN();
    const v = writeViewer(join(out, "replay"));
    writeFileSync(join(out, "replay", "viewer.json"), JSON.stringify({ format: "exhumo.viewer/1", capsule: null, kernel: v.kernel, sdk: "viewer/unkernel/web.mjs", lang: null }, null, 1));
  }
  return map;
}

// ---------------------------------------------------------------- build
export async function buildSite({ out, baseUrl = "", publicDir = PUBLIC_DIR, teamDirs = [], log = () => {}, built = null, capsules = null } = {}) {
  const fams = readFamilies(publicDir);
  const index = buildIndex(fams, { built, source: "atlas/public" });
  if (index.fams.some((f) => f.vis)) throw new Error("build-site: a non-public family reached the index");
  const base = baseUrl && !baseUrl.endsWith("/") ? baseUrl + "/" : baseUrl;
  if (existsSync(out) && readdirSync(out).length && !existsSync(join(out, "atlas-index.json"))) throw new Error(`build-site: ${out} is not empty and is not an atlas site (refusing to overwrite)`);
  rmSync(out, { recursive: true, force: true });
  const w = (p, s) => { const f = join(out, p); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, s); };
  const page = searchPage(index, { mode: "site" });
  w("index.html", page);
  w("atlas-index.json", JSON.stringify(index));
  w("favicon.svg", FAVICON);
  w("robots.txt", `User-agent: *\nAllow: /\n${base ? `Sitemap: ${base}sitemap.xml\n` : ""}`);
  const urls = ["index.html", "families/index.html", "fr/familles/index.html"];
  const replays = capsules ? await siteReplays(index, capsules, out, log) : {};
  for (const lang of ["en", "fr"]) {
    w(`${SEO[lang].dir}/index.html`, listPage(index, lang, base));
    for (const f of index.fams) { w(`${SEO[lang].dir}/${f.slug}.html`, familyPage(f, index, lang, base, replays)); urls.push(`${SEO[lang].dir}/${f.slug}.html`); }
  }
  w("sitemap.xml", `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `<url><loc>${esc((base || "") + u)}</loc></url>`).join("\n")}\n</urlset>\n`);
  // embargo: nothing of the team atlas may be in any output file
  const cans = canaries(teamDirs.filter((d) => existsSync(join(d, "families.jsonl"))));
  const leaks = scanLeaks(out, cans, { skip: /^replay[\/](viewer|lib)[\/]|\.(capsule|gz)$/ });
  if (leaks.length) { rmSync(out, { recursive: true, force: true }); log(`build-site: LEAK of private families, output removed: ${leaks.slice(0, 5).join("; ")}`); }
  const ib = Buffer.byteLength(JSON.stringify(index));
  const r = { ok: !leaks.length, out, replays: Object.keys(replays).length, pages: index.fams.length * 2, families: index.n, indexBytes: ib, indexGzip: gzipSync(JSON.stringify(index)).length, pageBytes: Buffer.byteLength(page), pageGzip: gzipSync(page).length, canaries: cans.length, leaks };
  log(`build-site: ${r.ok ? "ok" : "FAILED"} ${out}: ${r.families} families, ${r.pages} family pages, search page ${r.pageBytes} B (${r.pageGzip} B gzip), ${cans.length} private canaries checked${capsules ? `, ${Object.keys(replays).length} capsule(s) replayable in the browser` : ""}`);
  return r;
}
