// Crash Atlas search engine (exhumo-atlas-search/1): a pasted stack trace / panic / race report / goroutine dump
// -> "known family X (cause, affected versions, fix, how to replay it)" or "new family (how to capture it)".
//
// Isomorphic: no Node built-ins here, so the same file runs in the CLI, the MCP server and the static search page
// (site/build.mjs bundles it with lib/atlas/normalize.mjs into one inline script; nothing leaves the browser).
//
//   const index = buildIndex(families, { built })   // compact, PUBLIC families only (anything else is dropped)
//   const r = search(index, pastedText, { k: 5 })   // { verdict: known|related|new, confidence, matches, query, capture }
//
// Matching works on normalized function-name chains (lib/atlas/normalize.mjs: no addresses, arguments, line numbers,
// paths, goroutine ids, closure numbers, generic shapes, vendor prefixes or /vN suffixes), weighted by how rare a
// frame is in the atlas, plus the crash class (two different Go runtime errors are never the same bug), the failing
// test, and the version you run (a trace from a version after the family's fix is "related", not "known").
import { normalize, normMsg } from "./atlas/normalize.mjs";

export const SEARCH_FORMAT = "exhumo-atlas-search/1";
export const INDEX_FORMAT = "exhumo-atlas-index/1";
// tuned on the development set only (the derived atlas eval + the dev half of the held-out negatives): see
// site/README.md "How the numbers were measured"
export const THRESH = { known: 0.7, related: 0.45 };

// ---------------------------------------------------------------- paste clean-up
const LOGPFX = [
  /^\s*\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?\s+(?:(?:stdout|stderr)\s+[FP]\s+)?/, // RFC3339 / CRI log
  /^\s*[A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d \S+ [\w\-.\/]+(?:\[\d+\])?: /,                                    // syslog / journald
  /^\s*\[?\d\d:\d\d:\d\d(?:\.\d+)?\]?\s+/,                                                                   // [12:00:01]
  /^\s*[\w.\-]+\s+\|\s/,                                                                                     // docker compose "svc  | "
  /^\s*(?:>\s?)+/,                                                                                           // e-mail / markdown quote
];
const FRAME_LINE = /^\s*(?:created by )?[\w.\-~%]+(?:\/[\w.\-~%]+)*\.(?:\(\*?[\w\[\].,\s]+\)\.)?[\w$\[\].,]+(?:\(.*\))?(?: in goroutine \d+)?\s*$/;
const FILE_LINE = /^\s*(?:[A-Za-z]:)?[\w.\-\/\\@~%+ ]*\.go:\d+(?: \+0x[0-9a-f]+)?(?: fp=0x\w+ sp=0x\w+ pc=0x\w+)?\s*$/;

// [text](url) -> text, with balanced parentheses inside the URL (GitHub turns frames into links)
function unlink(s) {
  let out = "", i = 0;
  while (i < s.length) {
    const a = s.indexOf("[", i); if (a < 0) { out += s.slice(i); break; }
    const b = s.indexOf("](", a); const nl = s.indexOf("\n", a);
    if (b < 0 || (nl >= 0 && nl < b)) { out += s.slice(i, a + 1); i = a + 1; continue; }
    let d = 0, j = b + 1;
    for (; j < s.length; j++) { const c = s[j]; if (c === "(") d++; else if (c === ")") { d--; if (!d) break; } else if (c === "\n") break; }
    if (j >= s.length || s[j] !== ")") { out += s.slice(i, a + 1); i = a + 1; continue; }
    out += s.slice(i, a) + s.slice(a + 1, b); i = j + 1;
  }
  return out;
}

/** cleanPaste(raw) -> { text, notes[] }: what a developer pastes (issue markdown, log lines, JSON strings) -> a trace */
export function cleanPaste(raw) {
  const notes = [];
  let t = String(raw ?? "");
  if (t.length > 400000) { t = t.slice(0, 400000); notes.push("truncated to 400 kB"); }
  t = t.replace(/\r\n?/g, "\n").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\u00a0/g, " ");
  // a JSON-escaped log line: "panic: x\n\ngoroutine 1 [running]:\nmain.main()\n\t/x.go:3"
  if (!/\n/.test(t.trim()) && /\\n/.test(t)) {
    const u = t.trim().replace(/^"|"$/g, "");
    try { t = JSON.parse(`"${u}"`); } catch { t = u.replace(/\\r?\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\"/g, '"').replace(/\\\\/g, "\\"); }
    notes.push("unescaped a one-line (JSON) log");
  }
  t = t.replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  if (/\]\((?:https?:)?\/\//.test(t)) { t = unlink(t); notes.push("removed markdown links"); }
  // a frame and its file:line joined on one line (lost newlines in issue markdown or chat)
  const joined = /(\))[ \t]+((?:[A-Za-z]:)?[\w.\-\/\\@~%+]+\.go:\d+(?: \+0x[0-9a-f]+)?)/g;
  if (joined.test(t)) { t = t.replace(joined, "$1\n\t$2"); notes.push("split joined frame lines"); }
  t = t.replace(/^\s*```[\w-]*\s*$/gm, "").replace(/<\/?(?:details|summary|pre|code)>/g, "");
  // log prefixes: strip one when it is on most lines that carry trace content
  let lines = t.split("\n");
  for (const re of LOGPFX) {
    const hit = lines.filter((l) => re.test(l)).length;
    if (hit >= 3 && hit >= 0.5 * lines.filter((l) => l.trim()).length) { lines = lines.map((l) => l.replace(re, "")); notes.push("removed log prefixes"); }
  }
  // headerless frame lists (a partial paste without "goroutine N [state]:"): add one so the chain is parsed
  const hasHeader = lines.some((l) => /^\s*goroutine \d+ \[|Goroutine \d+ in state|WARNING: DATA RACE|^\s*(?:Previous )?(?:[Rr]ead|[Ww]rite) at 0x/.test(l));
  if (!hasHeader) {
    const fi = lines.findIndex((l, i) => (FRAME_LINE.test(l) && /[./]/.test(l) && (FILE_LINE.test(lines[i + 1] || "") || /\(.*\)\s*$/.test(l))) || /^\s*created by \S+\.\S+/.test(l));
    if (fi >= 0 && lines.slice(fi).some((l) => FILE_LINE.test(l) || /^\s*created by /.test(l))) { lines.splice(fi, 0, "goroutine 1 [running]:"); notes.push("partial paste: no goroutine header"); }
  }
  // frames pasted without their argument list ("pkg.(*T).m" then "\tfile.go:12"): give them one
  lines = lines.map((l, i) => (FRAME_LINE.test(l) && !/\)\s*$/.test(l) && !/^\s*created by /.test(l) && FILE_LINE.test(lines[i + 1] || "") ? l.replace(/\s*$/, "(...)") : l));
  return { text: lines.join("\n"), notes };
}

// ---------------------------------------------------------------- crash classes
// Go runtime errors: a class is a different bug from every other class
const CLASSES = [
  ["send-closed", /send on closed channel/i], ["close-closed", /close of closed channel/i], ["close-nil", /close of nil channel/i],
  ["nil-deref", /nil pointer dereference|invalid memory address/i], ["index-range", /index out of range/i], ["slice-range", /slice bounds out of range/i],
  ["map-write", /concurrent map writes/i], ["map-rw", /concurrent map read and map write/i], ["map-iter", /concurrent map iteration and map write/i],
  ["deadlock", /all goroutines are asleep/i], ["wg-negative", /negative WaitGroup counter/i], ["unlock", /unlock of unlocked (?:RW)?mutex/i],
  ["timeout", /test timed out|\btime ?out\b/i], ["leak", /goleak|found unexpected goroutines/i], ["race", /\bdata race\b|WARNING: DATA RACE/i],
  ["dup-metrics", /duplicate metrics collector registration/i], ["oom", /out of memory/i], ["stack-overflow", /stack overflow|goroutine stack exceeds/i],
];
const MAPS = new Set(["map-write", "map-rw", "map-iter"]);
// a message that says nothing beyond "it panicked" is no evidence
const informative = (m) => toks(normMsg(m || "").replace(/\b(?:goleak|timeout|race|N)\b/g, "")).length >= 2;
export function crashClass(msg) { for (const [k, re] of CLASSES) if (re.test(msg || "")) return k; return msg && informative(msg) ? "custom" : ""; }
function classCompat(a, b) {
  if (!a || !b) return 0.5;
  if (a === b) return 1;
  if (MAPS.has(a) && MAPS.has(b)) return 0.7;            // the same unsynchronized map shows up as either
  if ((a === "race" && b !== "custom") || (b === "race" && a !== "custom")) return 0.35; // a race report vs its crash
  if (a === "custom" || b === "custom") return 0.3;
  return 0;
}
const STOP = new Set("the a an and or of in on to is it for with by at from as be this that when after before then panic error runtime goroutine func go main sometimes crash crashes fatal".split(" "));
const toks = (s) => (s || "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1 && !STOP.has(t) && !/^\d+$/.test(t));
function jacc(a, b) { const A = new Set(toks(a)), B = new Set(toks(b)); if (!A.size || !B.size) return 0; let i = 0; for (const t of A) if (B.has(t)) i++; return i / (A.size + B.size - i); }
function msgSim(qm, sm) {
  if (!qm || !sm) return 0;
  const a = normMsg(qm), b = normMsg(sm);
  if (a === b) return 1;
  if (a.startsWith(b) || b.startsWith(a)) return 0.85;
  return jacc(a, b);
}

// ---------------------------------------------------------------- versions
const semv = (v) => { const m = String(v || "").match(/^v?(\d+)\.(\d+)(?:\.(\d+))?/); return m ? [+m[1], +m[2], +(m[3] || 0)] : null; };
const cmpv = (a, b) => { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };
const modTail = (m) => String(m || "").replace(/\/v\d+$/, "").split("/").slice(-1)[0].toLowerCase();
function versionCheck(fam, q) {
  const mod = fam.lib; if (!mod || !q.versions) return null;
  const want = modTail(mod.split(" ")[0]);
  const hit = Object.entries(q.versions).find(([m]) => m !== "go" && (m.replace(/\/v\d+$/, "") === mod || modTail(m) === want));
  if (!hit) return null;
  const yours = hit[1], v = semv(yours); const a = fam.aff || {};
  const fixed = semv(a.firstFixed), bad = semv(a.firstBad), last = semv(a.lastBad || a.lastBadSeen);
  let status = "unknown";
  if (v && fixed && cmpv(v, fixed) >= 0) status = "after-fix";
  else if (v && bad && cmpv(v, bad) < 0) status = "before-introduced";
  else if (v && ((bad && cmpv(v, bad) >= 0) || (last && cmpv(v, last) <= 0))) status = "in-range";
  return { module: hit[0], yours, status };
}

// ---------------------------------------------------------------- query
const TESTFAIL = /^\s*--- FAIL: (Test\w+)/gm;
const TESTLINE = /^\s+([\w]+\.go):(\d+): (.+)$/gm;
/** parseQuery(raw) -> the normalized query (normalize() + failing tests, test-output lines, parse notes) */
export function parseQuery(raw) {
  const { text, notes } = cleanPaste(raw);
  const q = normalize(text);
  q.notes = notes;
  q.failTests = [...new Set([...text.matchAll(TESTFAIL)].map((m) => m[1]))];
  q.testLines = [...text.matchAll(TESTLINE)].map((m) => normMsg(`${m[1]}:${m[2]}: ${m[3]}`)).slice(0, 40);
  q.race = /WARNING: DATA RACE/.test(text);
  q.cls = q.race && !/^panic|^fatal/.test(q.msg || "") ? "race" : crashClass(q.msg);
  q.size = text.length;
  return q;
}

// ---------------------------------------------------------------- index
const slugOf = (id) => id.toLowerCase().replace(/[#:/]+/g, "-").replace(/[^a-z0-9.\-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
const GALLERY = { "grpc-go#6854": "grpc-go-6854", "quic-go#4705": "quic-go-4705", "nats.go#1882": "nats.go-1882", "fasthttp#1205": "fasthttp-1205" };
const ver = (s) => (s && typeof s === "string" ? s : undefined);

function reproOf(f) {
  const r = (f.replays || []).find((x) => x.seed != null && x.hash) || (f.replays || [])[0];
  const out = {};
  if (GALLERY[f.id]) out.gallery = GALLERY[f.id];
  if (r && r.seed != null) {
    const img = String(r.image || "").split("/").pop();
    out.replay = { image: img, digest: r.digest || undefined, seed: r.seed, hash: r.hash || undefined, args: r.args || [], version: ver(r.version) };
    const ck = /chaos=([\d.]+) jump=(\d+)/.exec(r.clock || ""); if (ck) { out.replay.chaos = +ck[1]; out.replay.jump = +ck[2]; }
  } else if (r && r.crashState) out.crashState = { state: r.crashState, workload: r.workload };
  const sc = f.scenario?.clock; const prof = f.clockProfile && Object.values(f.clockProfile).filter((x) => x.fails).sort((a, b) => b.fails / b.runs - a.fails / a.runs)[0];
  if (sc && sc.chaos != null) out.clock = { chaos: sc.chaos, jump: sc.jump };
  else if (prof) out.clock = { chaos: prof.chaos, jump: prof.jump };
  if (f.fixCheck) out.fixCheck = f.fixCheck.seeds ? { seeds: f.fixCheck.seeds, failed: f.fixCheck.failed || 0 } : { checked: true };
  // the canonical capsule (exhumo.capsule/2): the run that reproduces the family, by run id
  if (f.capsule?.id) out.capsule = { file: f.capsule.file, id: f.capsule.id, seed: f.capsule.seed, hash: f.capsule.hash, image: f.capsule.image, ...(f.capsule.url ? { url: f.capsule.url } : {}) };
  return out;
}

/** buildIndex(families, opts) -> compact index (JSON-serializable). Only visibility === "public" families are kept. */
export function buildIndex(families, { built = null, source = "atlas/public", privateOk = false } = {}) {
  // privateOk: the local team index only (CLI/MCP on the team's own machine). The page, the site and every file
  // that is shipped are built with the default, which keeps visibility === "public" and nothing else.
  const pub = families.filter((f) => f && (f.visibility === "public" || (privateOk && typeof f.visibility === "string")));
  const ids = new Set(pub.map((f) => f.id));
  const fams = pub.map((f) => {
    const L = f.library || {};
    const sigs = (f.sigs || []).map((s) => {
      const gs = (s.goroutines?.length ? s.goroutines : s.frames?.length ? [{ state: "", frames: s.frames }] : []).map((g) => [g.state || "", ...g.frames.slice(0, 12)]);
      const o = { m: s.msgClass || "" }; if (gs.length) o.g = gs; if (s.tests?.length) o.t = s.tests; if (s.lang && s.lang !== "go") o.l = s.lang;
      return o;
    });
    if (!sigs.length && f.msgClass) sigs.push({ m: f.msgClass });
    const aff = L.affected || {}; const a = {};
    for (const k of ["firstBad", "lastBad", "lastBadSeen", "firstFixed", "firstFixedTested", "lastGood"]) if (ver(aff[k])) a[k] = aff[k];
    const e = { id: f.id, slug: slugOf(f.id), t: f.title, st: f.status, ...(f.visibility !== "public" ? { vis: f.visibility } : {}), lib: L.module || undefined, up: L.upstream || undefined, aff: a, sigs };
    if (L.fixRef || L.fixCommit) e.fix = { ref: L.fixRef, commit: L.fixCommit };
    if (L.introducedRef || L.introducedCommit) e.intro = { ref: L.introducedRef, commit: L.introducedCommit };
    if (f.issue?.url) e.issue = { ref: f.issue.ref, url: f.issue.url };
    if (f.category) e.cat = [f.category.type, f.category.subtype].filter(Boolean).join(" / ");
    if (f.kind) e.kind = f.kind;
    if (f.lang) e.lang = f.lang;
    if (f.note) e.note = String(f.note).slice(0, 400);
    const sib = (f.siblings || []).filter((s) => ids.has(s.family)).map((s) => ({ id: s.family, rel: s.relation, fixKills: s.fixKills ?? null }));
    if (sib.length) e.sib = sib;
    e.repro = reproOf(f);
    return e;
  });
  // document frequency of frame keys (and of bare function names) over families
  const df = {};
  for (const f of fams) { const ks = new Set(); for (const s of f.sigs) for (const g of s.g || []) for (const k of g.slice(1)) { ks.add(k); ks.add("~" + fn(k)); } for (const k of ks) df[k] = (df[k] || 0) + 1; }
  return { format: INDEX_FORMAT, built, source, n: fams.length, fams, df };
}
const fn = (k) => k.split(".").slice(-2).join(".");

// ---------------------------------------------------------------- scoring
function idfOf(index) {
  const N = index.n || index.fams.length;
  return (k) => Math.log(1 + N / ((index.df[k] || 0) + 0.5));
}
const GENERIC = /^(main\.main|main\.func|main\.main\.func|main\.init|testing\.\w+|\*\.\w+)$/;
function cover(sf, qset, qfn, idf, lim = 8) {
  let num = 0, den = 0;
  sf.slice(0, lim).forEach((k, i) => {
    const w = (GENERIC.test(k) ? 0.25 : 1) * idf(k) / (1 + 0.3 * i);
    den += w; num += w * (qset.has(k) ? 1 : qfn.has(fn(k)) ? 0.7 : 0);
  });
  return den ? num / den : 0;
}
function chainScore(sf, qf, idf) {
  const qs = new Set(qf), qn = new Set(qf.map(fn)), ss = new Set(sf), sn = new Set(sf.map(fn));
  const a = cover(sf, qs, qn, idf), b = cover(qf, ss, sn, idf, 6);
  // a chain made only of generic frames (main.main, a test function) says nothing about which bug it is
  if (!sf.some((k) => !GENERIC.test(k)) || !qf.some((k) => !GENERIC.test(k))) return { s: 0, a: 0, b: 0, top: 0 };
  const top = sf[0] && !GENERIC.test(sf[0]) && (qf[0] === sf[0] ? 1 : qf.slice(0, 3).includes(sf[0]) ? 0.7 : qn.has(fn(sf[0])) ? 0.5 : 0);
  return { s: 0.55 * a + 0.25 * b + 0.2 * top, a, b, top };
}
function framesScore(sg, qg, idf) {
  // sg: [[state, ...frames]], qg: [{state, frames}]
  if (!sg.length || !qg.length) return null;
  const per = sg.map((g) => {
    const sf = g.slice(1); let best = { s: 0 };
    for (const h of qg) { const c = chainScore(sf, h.frames, idf); const st = g[0] && h.state && g[0] === h.state ? 0.05 : 0; if (c.s + st > best.s) best = { ...c, s: Math.min(1, c.s + st) }; }
    return best;
  });
  if (sg.length === 1) return per[0];
  // several goroutines (leak, deadlock, race): partial evidence is not punished for what it does not show
  const sorted = [...per].sort((x, y) => y.s - x.s);
  const s = qg.length < sg.length ? sorted.slice(0, Math.max(1, qg.length)).reduce((a, x) => a + x.s, 0) / Math.max(1, qg.length) : per.reduce((a, x) => a + x.s, 0) / per.length;
  return { s: Math.min(1, 0.85 * s + 0.15 * sorted[0].s), a: sorted[0].a, b: sorted[0].b, top: sorted[0].top };
}

function scoreSig(q, f, s, idf) {
  const why = [];
  const sCls = crashClass(s.m);
  const cc = classCompat(q.cls, sCls);
  const qHasFrames = q.goroutines.length > 0 && q.lang !== "text";
  const sHasFrames = (s.g || []).length > 0;
  const testHit = (s.t || []).some((t) => q.failTests.includes(t) || (q.tests || []).includes(t));
  let sc = 0;
  if (qHasFrames && sHasFrames) {
    const fr = framesScore(s.g, q.goroutines, idf);
    const ms = sCls === "custom" && q.cls === "custom" ? msgSim(q.msg, s.m) : cc;
    sc = 0.62 * fr.s + 0.28 * ms + 0.1 * (testHit ? 1 : 0);
    if (fr.a >= 0.5) why.push(`stack: ${Math.round(fr.a * 100)}% of the family's frames found`);
    if (fr.top === 1) why.push("same top frame");
    if (cc === 0) { sc *= 0.5; why.push(`different crash type (${q.cls} vs ${sCls})`); }
    else if (cc === 1 && sCls !== "custom") why.push(`same crash type (${sCls})`);
    // the family's own top frame must be there for a "known" verdict
    if (fr.top < 0.5 && fr.a < 0.8) sc = Math.min(sc, THRESH.known - 0.02);
    return { s: sc, why, fr: fr.s };
  }
  if (!sHasFrames) {
    // test-output / symptom families: failing test name + the test's own message line
    const tm = Math.max(msgSim(q.msgClass, s.m), ...q.testLines.map((l) => msgSim(l, s.m)), sCls && sCls !== "custom" && cc === 1 ? 0.8 : 0, 0);
    const exact = sCls === "custom" && normMsg(q.msgClass) === normMsg(s.m) && toks(s.m).length >= 4;
    if (testHit) { sc = 0.6 + 0.38 * tm; why.push("same failing test"); if (tm > 0.6) why.push("same failure message"); }
    else if (exact) { sc = 0.8; why.push("same failure message (word for word)"); }
    else if (sCls === "custom" && tm >= 0.6) { sc = 0.75 * tm; why.push("similar failure message"); }
    else sc = Math.min(0.4, 0.5 * tm * (sCls === "custom" ? 1 : 0.6));
    return { s: sc, why };
  }
  // the query has no usable chain (prose, a panic line, a test name): identifiers mentioned + message
  const ids = new Set([...(q.goroutines[0]?.frames || []).flatMap((k) => k.split(".")).filter((x) => x !== "*" && x !== "func"), ...(q.words || [])].map((x) => x.toLowerCase()));
  const parts = new Set(s.g.flatMap((g) => g.slice(1)).flatMap((k) => k.split(".")).map((x) => x.toLowerCase()).filter((x) => x !== "func"));
  // the family's top frame, named in full (Type and method, or package and function)
  const tp = s.g[0][1] ? s.g[0][1].split(".").filter((x) => x !== "func").slice(-2).map((x) => x.toLowerCase()) : [];
  const topHit = tp.length === 2 && tp.every((x) => ids.has(x));
  const hits = [...ids].filter((x) => parts.has(x) && x.length > 3).length;
  const idh = Math.min(1, hits / 3);
  sc = 0.3 * cc + 0.3 * idh + (topHit ? 0.25 : 0) + (testHit ? 0.3 : 0);
  // a distinctive failing test name (TestCockroach13197) plus a compatible crash type
  if (testHit) { sc = Math.max(sc, 0.62 + (cc === 1 ? 0.28 : cc >= 0.5 ? 0.06 : 0)); why.push("same failing test"); }
  if (cc === 0) sc *= 0.5;
  if (hits) why.push(`${hits} function name(s) in common`);
  if (topHit) why.push("names the family's top frame");
  if (!testHit && !(topHit && cc === 1)) sc = Math.min(sc, THRESH.related + 0.1);
  return { s: Math.min(1, sc), why };
}

function scoreFamily(q, f, idf) {
  let best = { s: 0, why: [] };
  for (const s of f.sigs) { const r = scoreSig(q, f, s, idf); if (r.s > best.s) best = r; }
  // module agreement: a chain from another library is weak evidence
  if (f.lib && q.modules?.length && q.lang === "go" && best.s > 0) {
    const want = modTail(f.lib.split(" ")[0]);
    const mine = q.modules.some((m) => m.replace(/\/v\d+$/, "") === f.lib || modTail(m) === want);
    if (!mine && !/^goker\//.test(f.lib) && !/^(main|example)/.test(f.lib)) { best.s *= 0.8; best.why.push(`no frame from ${f.lib}`); }
  }
  const vc = versionCheck(f, q);
  if (vc?.status === "after-fix") { best.s = Math.min(best.s, THRESH.known - 0.05); best.why.push(`your ${vc.module} ${vc.yours} is at or after the fix (${f.aff.firstFixed}): a regression or a different bug`); }
  else if (vc?.status === "before-introduced") { best.s = Math.min(best.s, THRESH.known - 0.05); best.why.push(`your ${vc.module} ${vc.yours} predates the bug (${f.aff.firstBad})`); }
  else if (vc?.status === "in-range") best.why.push(`your ${vc.module} ${vc.yours} is in the affected range`);
  return { ...best, vc };
}

export const verdictOf = (s) => (s >= THRESH.known ? "known" : s >= THRESH.related ? "related" : "new");

/** search(index, rawText, {k}) -> result document (exhumo-atlas-search/1) */
export function search(index, raw, { k = 5, now = () => (typeof performance !== "undefined" ? performance.now() : Date.now()) } = {}) {
  const t0 = now();
  const q = parseQuery(raw);
  const idf = idfOf(index);
  const empty = !String(raw || "").trim();
  const scored = empty ? [] : index.fams.map((f) => ({ f, ...scoreFamily(q, f, idf) })).filter((x) => x.s > 0.05).sort((a, b) => b.s - a.s || a.f.id.localeCompare(b.f.id));
  // two families of the same library can tie (siblings): the confidence says so
  const top = scored[0];
  let confidence = top ? top.s : 0;
  if (top && scored[1] && top.s - scored[1].s < 0.03 && verdictOf(scored[1].s) === verdictOf(top.s)) confidence = Math.max(0, confidence - 0.05);
  const verdict = empty ? "new" : verdictOf(top ? top.s : 0);
  const matches = scored.slice(0, k).map(({ f, s, why, vc }) => ({ id: f.id, slug: f.slug, score: +s.toFixed(3), verdict: verdictOf(s), why, versionCheck: vc || undefined, family: f }));
  return {
    engine: SEARCH_FORMAT, atlas: { families: index.n, built: index.built, source: index.source },
    verdict, confidence: +confidence.toFixed(3),
    query: { lang: q.lang, kind: q.kind, crashType: q.cls || null, message: q.msgClass || null, frames: (q.frames || []).slice(0, 6), goroutines: q.goroutines.length, versions: q.versions || {}, tests: q.failTests, notes: q.notes, chars: q.size },
    matches, ms: +(now() - t0).toFixed(2),
  };
}

// ---------------------------------------------------------------- commands shown to the user
const sh = (s) => (/^[\w@%+=:,./-]+$/.test(String(s)) ? String(s) : `'${String(s).replace(/'/g, `'\\''`)}'`);
/** the reproduce commands of a family: { replay, gallery, hunt, capsule } (strings or null) */
export function reproduceCommands(f, { cmd = "exhumo" } = {}) {
  const r = f.repro || {}; const o = {};
  if (r.gallery) o.gallery = `${cmd} gallery replay ${r.gallery}`;
  if (r.replay) {
    const p = r.replay; const fl = [];
    if (p.chaos != null && !(p.chaos === 0.05 && p.jump === 4)) fl.push(`--chaos ${p.chaos} --jump ${p.jump}`);
    o.replay = `${cmd} replay ${sh(p.image || "<image.cpio.gz>")} --seed ${p.seed}${fl.length ? " " + fl.join(" ") : ""}${p.hash ? ` --expect ${p.hash}` : ""}${p.args?.length ? ` -- ${p.args.map(sh).join(" ")}` : ""}`;
    o.digest = p.digest || null;
  }
  if (r.capsule) o.capsule = `${cmd} capsule verify ${sh(r.capsule.file)}`;
  const c = r.clock; const tst = f.sigs.flatMap((s) => s.t || [])[0];
  o.hunt = `${cmd} hunt <your-test-binary-or-package> --seeds 1..200${c && c.chaos != null ? ` --chaos ${c.chaos} --jump ${c.jump}` : ""} -- ${tst ? `-test.run '^${tst}$'` : "<args>"}`;
  return o;
}
/** what to do with a new family */
export function captureSteps(q, { cmd = "exhumo" } = {}) {
  const t = q.tests?.[0];
  return [
    t ? `${cmd} flaky --seeds 1..50 -- go test -run '^${t}$' ./<package>` : `${cmd} flaky --seeds 1..50 -- go test -run '^TestThatFails$' ./<package>`,
    `${cmd} hunt <package-or-binary> --seeds 1..200 -- <args>`,
    `${cmd} explain --from .exhumo/<hunt-dir> --seed <failing seed>`,
  ];
}
