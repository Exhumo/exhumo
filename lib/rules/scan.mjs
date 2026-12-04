// Rule matcher: reads Go source (a package or module dir, optionally the source of its direct dependencies from the
// module cache) and, optionally, a failure symptom or trace; ranks mechanism families (lib/rules/families.mjs) by
// evidence and turns the best one into a concrete seed plan for `exhumo hunt`. Deterministic, no network, no model.
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative, dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { FAMILIES, SCHEDULES, familyStatus } from "./families.mjs";

const MAX_FILES = 6000, MAX_BYTES = 2 << 20;
const SKIP_DIR = /^(\.git|vendor|testdata|node_modules|\.exhumo|examples?|_\w+)$/;

// Go source with comments and string/rune literal contents removed (line structure kept, so line numbers hold)
export function stripGo(src) {
  let out = "", i = 0; const n = src.length;
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (c === "/" && d === "/") { while (i < n && src[i] !== "\n") i++; continue; }
    if (c === "/" && d === "*") { i += 2; while (i < n && !(src[i] === "*" && src[i + 1] === "/")) { if (src[i] === "\n") out += "\n"; i++; } i += 2; continue; }
    if (c === '"' || c === "'") { const q = c; out += q + q; i++; while (i < n && src[i] !== q && src[i] !== "\n") { if (src[i] === "\\") i++; i++; } i++; continue; }
    if (c === "`") { out += "``"; i++; while (i < n && src[i] !== "`") { if (src[i] === "\n") out += "\n"; i++; } i++; continue; }
    out += c; i++;
  }
  return out;
}

// top-level functions: { name, recv, start (line, 1-based), body }
export function splitFuncs(code) {
  const lines = code.split("\n"), fns = []; let cur = null;
  for (let k = 0; k < lines.length; k++) {
    const m = /^func\s*(\(\s*\w*\s*\*?\s*([\w.]+)(\[[^\]]*\])?\s*\))?\s*(\w+)/.exec(lines[k]);
    if (m) { if (cur) fns.push(cur); cur = { name: m[4], recv: m[2] || "", start: k + 1, lines: [lines[k]] }; continue; }
    if (cur) { if (/^(type|var|const|import)\b/.test(lines[k])) { fns.push(cur); cur = null; } else cur.lines.push(lines[k]); }
  }
  if (cur) fns.push(cur);
  return fns.map((f) => ({ name: f.name, recv: f.recv, start: f.start, body: f.lines.join("\n") }));
}

function walk(dir, out, root, depth = 0) {
  if (out.length >= MAX_FILES || depth > 12) return;
  let ents; try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP_DIR.test(e.name)) walk(p, out, root, depth + 1); }
    else if (e.isFile() && e.name.endsWith(".go")) { try { if (statSync(p).size <= MAX_BYTES) out.push(p); } catch { } }
    if (out.length >= MAX_FILES) return;
  }
}

// go.mod of dir (or the nearest parent): { file, module, require: [{ path, version, indirect }] }
export function readGoMod(dir) {
  let d = resolve(dir);
  for (let k = 0; k < 8; k++) {
    const f = join(d, "go.mod");
    if (existsSync(f)) {
      const t = readFileSync(f, "utf8"), req = [];
      const mod = /^module\s+(\S+)/m.exec(t)?.[1] || "";
      const block = [...t.matchAll(/^require\s*\(([\s\S]*?)^\)/gm)].map((m) => m[1]).join("\n") + "\n" + [...t.matchAll(/^require\s+([^\s(]\S*\s+\S+.*)$/gm)].map((m) => m[1]).join("\n");
      for (const l of block.split("\n")) { const m = /^\s*(\S+)\s+(v\S+)(.*\/\/\s*indirect)?/.exec(l); if (m) req.push({ path: m[1], version: m[2], indirect: !!m[3] }); }
      const repl = {};
      for (const m of t.matchAll(/^\s*(?:replace\s+)?(\S+)(?:\s+v\S+)?\s+=>\s+(\S+)(?:\s+(v\S+))?/gm)) repl[m[1]] = { path: m[2], version: m[3] || null };
      return { file: f, dir: d, module: mod, require: req, replace: repl };
    }
    const up = dirname(d); if (up === d) break; d = up;
  }
  return null;
}

const escMod = (p) => p.replace(/[A-Z]/g, (c) => "!" + c.toLowerCase());
let modCache;
export function goModCache() {
  if (modCache !== undefined) return modCache;
  if (process.env.GOMODCACHE) return (modCache = process.env.GOMODCACHE);
  const r = spawnSync("go", ["env", "GOMODCACHE"], { encoding: "utf8" });
  modCache = r.status === 0 && r.stdout.trim() ? r.stdout.trim() : join(process.env.GOPATH || join(homedir(), "go"), "pkg", "mod");
  return modCache;
}

// source dirs of the direct requirements (deps = "direct"), all (deps = "all") or the ones whose path starts with a
// prefix (deps = "github.com/x/y,..."); only modules present in the module cache (nothing is downloaded)
export function depDirs(gm, deps = "direct") {
  if (!gm || !deps || deps === "none") return [];
  const want = deps === "all" ? () => true : deps === "direct" ? (r) => !r.indirect : ((ps) => (r) => ps.some((p) => r.path.startsWith(p)))(String(deps).split(","));
  const out = [];
  for (const r of gm.require.filter(want)) {
    const rp = gm.replace[r.path];
    if (rp && /^[./]/.test(rp.path)) { const d = resolve(gm.dir, rp.path); if (existsSync(d)) out.push({ path: r.path, version: "local", dir: d }); continue; }
    const p = rp?.path || r.path, v = rp?.version || r.version;
    const d = join(goModCache(), `${escMod(p)}@${escMod(v)}`);
    out.push({ path: p, version: v, dir: d, missing: !existsSync(d) });
  }
  return out;
}

// --- package-level checks (cross-function evidence) ---
const CLOSE_RE = /^(Close|CloseNow|close|Stop|stop|Shutdown|shutdown|GracefulStop|Disconnect|disconnect|Release|release|Drain|drain|Terminate|Exit)\w*$/;
const chanName = (s) => s.split(".").pop();
const PKG = {
  closedFieldUsed(fns) {
    const hits = [];
    for (const f of fns.filter((f) => CLOSE_RE.test(f.name))) for (const m of f.body.matchAll(/\b\w+\.(\w+)\s*=\s*nil\b/g)) {
      const fld = m[1], users = fns.filter((g) => g !== f && !CLOSE_RE.test(g.name) && new RegExp(`\\.${fld}\\b`).test(g.body) && !/\.R?Lock\(\)/.test(g.body));
      if (users.length) hits.push({ f, detail: `${f.name} sets .${fld} = nil; read by ${users.slice(0, 3).map((u) => u.name).join(", ")}` });
    }
    return hits;
  },
  chanClosedTwice(fns) {
    const by = {};
    for (const f of fns) for (const m of f.body.matchAll(/\bclose\(\s*([\w.]+)\s*\)/g)) (by[chanName(m[1])] ||= new Set()).add(f);
    return Object.entries(by).filter(([, s]) => s.size > 1).map(([c, s]) => { const l = [...s]; return { f: l[0], detail: `close(${c}) in ${l.slice(0, 3).map((x) => x.name).join(" and ")}` }; });
  },
  chanSendAndClose(fns) {
    const closers = {}, senders = {};
    for (const f of fns) {
      for (const m of f.body.matchAll(/\bclose\(\s*([\w.]+)\s*\)/g)) (closers[chanName(m[1])] ||= new Set()).add(f);
      for (const m of f.body.matchAll(/(?:^|[\s;{(])([\w.]+)\s*<-\s*[^\s-]/gm)) (senders[chanName(m[1])] ||= new Set()).add(f);
    }
    const hits = [];
    for (const [c, cs] of Object.entries(closers)) { const ss = [...(senders[c] || [])].filter((g) => !cs.has(g)); if (ss.length) hits.push({ f: [...cs][0], detail: `close(${c}) in ${[...cs][0].name}; sends on ${c} in ${ss.slice(0, 3).map((x) => x.name).join(", ")}` }); }
    return hits;
  },
  wgAddAndWaitInClose(fns) {
    const hits = [];
    for (const f of fns.filter((f) => CLOSE_RE.test(f.name))) for (const m of f.body.matchAll(/\b([\w.]+)\.Wait\(\)/g)) {
      const wg = chanName(m[1]); if (!/wg|WaitGroup|group|workers|routines/i.test(wg)) continue;
      const adders = fns.filter((g) => g !== f && new RegExp(`\\b${wg}\\.Add\\(`).test(g.body));
      if (adders.length) hits.push({ f, detail: `${f.name} waits on ${wg}; ${adders.slice(0, 3).map((a) => a.name).join(", ")} call ${wg}.Add` });
    }
    return hits;
  },
  lockOrderInversion(fns) {
    const pairs = new Map();
    for (const f of fns) {
      const seq = [...f.body.matchAll(/\b([\w.]+)\.(R?Lock|R?Unlock)\(\)/g)].map((m) => ({ l: m[1], op: m[2] }));
      const held = [];
      for (const s of seq) {
        if (/Unlock/.test(s.op)) { const i = held.lastIndexOf(s.l); if (i >= 0) held.splice(i, 1); continue; }
        for (const h of held) if (h !== s.l) { const k = `${h}\u0000${s.l}`; if (!pairs.has(k)) pairs.set(k, f); }
        held.push(s.l);
      }
    }
    const hits = [];
    for (const [k, f] of pairs) { const [a, b] = k.split("\u0000"); const g = pairs.get(`${b}\u0000${a}`); if (g && a < b) hits.push({ f, detail: `${f.name} locks ${a} then ${b}; ${g.name} locks ${b} then ${a}` }); }
    return hits;
  },
};

// --- trace / stack ---
// Go function names in a stack trace: pkg.(*T).Method / pkg.Func, normalized to "T.Method" / "Func"
export function traceFuncs(text) {
  const out = new Set();
  for (const m of String(text || "").matchAll(/(?:^|\s)([\w./-]+?)\.(?:\(\*?(\w+)(?:\[[^\]]*\])?\)\.)?(\w+)(?:\.func\d+)*\(/gm)) out.add(m[2] ? `${m[2]}.${m[3]}` : m[3]);
  return out;
}

/**
 * match({ dir, deps, symptom, trace, harnessOnly }) -> { families: [...ranked], files, deps, harness }
 * dir: package or module dir. symptom: failure message or --match regex text. trace: failure output (stack).
 */
export function match(o = {}) {
  const dir = resolve(o.dir || ".");
  const gm = readGoMod(dir);
  const deps = depDirs(gm, o.deps ?? "direct");
  const files = []; walk(dir, files, dir);
  const own = files.length;
  for (const d of deps.filter((d) => !d.missing)) walk(d.dir, files, d.dir);
  const units = []; // { file, rel, fns, test }
  for (const f of files) {
    let src; try { src = readFileSync(f, "utf8"); } catch { continue; }
    const code = stripGo(src);
    const dep = deps.find((d) => f.startsWith(d.dir));
    const rel = dep ? `${dep.path}@${dep.version}/${relative(dep.dir, f).split("\\").join("/")}` : relative(dir, f).split("\\").join("/") || f;
    units.push({ file: f, rel, test: f.endsWith("_test.go"), dep: !!dep, fns: splitFuncs(code) });
  }
  const lib = units.filter((u) => !u.test);
  const allFns = lib.flatMap((u) => u.fns.map((fn) => ({ ...fn, rel: u.rel })));
  const tfuncs = traceFuncs(o.trace);
  const symptom = [o.symptom, o.trace].filter(Boolean).join("\n");
  const results = [];
  for (const fam of FAMILIES) {
    let score = 0; const hits = [];
    for (const d of fam.detect.fn || []) {
      let n = 0;
      for (const fn of allFns) {
        if (d.name && !d.name.test(fn.name)) continue;
        const body = d.strip ? fn.body.replace(d.strip, "") : fn.body;
        if (!d.all.every((re) => re.test(body))) continue;
        if ((d.none || []).some((re) => re.test(body))) continue;
        const inTrace = tfuncs.has(fn.recv ? `${fn.recv}.${fn.name}` : fn.name);
        n++; if (hits.length < 40) hits.push({ where: `${fn.rel}:${fn.start}`, fn: fn.recv ? `(${fn.recv}).${fn.name}` : fn.name, why: d.why, inTrace, w: d.w });
      }
      score += d.w * Math.min(n, 3);
    }
    for (const d of fam.detect.pkg || []) {
      const byFile = {}; for (const fn of allFns) (byFile[dirname(fn.rel)] ||= []).push(fn);
      let n = 0;
      for (const fns of Object.values(byFile)) for (const h of PKG[d.check](fns)) {
        n++; if (hits.length < 40) hits.push({ where: `${h.f.rel}:${h.f.start}`, fn: h.f.recv ? `(${h.f.recv}).${h.f.name}` : h.f.name, why: d.why, detail: h.detail, inTrace: tfuncs.has(h.f.recv ? `${h.f.recv}.${h.f.name}` : h.f.name), w: d.w });
      }
      score += d.w * Math.min(n, 3);
    }
    let sym = 0; for (const s of fam.detect.symptom || []) if (symptom && s.re.test(symptom)) sym = Math.max(sym, s.w);
    const inTrace = hits.filter((h) => h.inTrace).length;
    const total = Math.round((score + 2.5 * sym + 4 * Math.min(inTrace, 3)) * 10) / 10;
    hits.sort((a, b) => (b.inTrace - a.inTrace) || (b.w - a.w));
    if (total > 0) results.push({ id: fam.id, score: total, sourceScore: Math.round(score * 10) / 10, symptomScore: sym, inTrace, status: familyStatus(fam.id), hits: hits.slice(0, 8), nHits: hits.length });
  }
  results.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
  return { dir, module: gm?.module || null, deps: deps.map((d) => ({ path: d.path, version: d.version, scanned: !d.missing })), files: { own, total: units.length }, harness: harnessFocus(units.filter((u) => u.test && !u.dep)), families: results };
}

// what the test in the target dir already does concurrently (advice for a focused harness)
export function harnessFocus(tests) {
  const fns = tests.flatMap((u) => u.fns.filter((f) => /^Test/.test(f.name)).map((f) => ({ ...f, rel: u.rel })));
  if (!fns.length) return { tests: 0 };
  const body = fns.map((f) => f.body).join("\n");
  const gos = (body.match(/\bgo\s+(func\b|\w)/g) || []).length;
  const closes = (body.match(/\.(Close|Stop|Shutdown|GracefulStop|Disconnect|Release|Drain|Unsubscribe|Cancel)\w*\(/g) || []).length;
  const loops = /for\s+\w+\s*:=\s*0;[^{]*(rounds?|iters?|\d{2,})|for\s+range\s+\d{2,}|for\s+\w+\s*:=\s*range\s+\d{2,}/.test(body);
  const watchdog = /HANG|time\.After\(|runtime\.Stack|NumGoroutine|goleak/.test(body);
  const advice = [];
  if (!gos) advice.push({ en: "the test starts no goroutine: a schedule can only reorder what runs concurrently; run the operations from goroutines (exhumo template)", fr: "le test ne lance aucune goroutine : un planning ne peut réordonner que ce qui tourne en parallèle ; lancez les opérations depuis des goroutines (exhumo template)" });
  if (gos && !closes) advice.push({ en: "nothing is closed/stopped while goroutines run: most window bugs need a Close/Stop/cancel during the operations", fr: "rien n'est fermé/arrêté pendant que les goroutines tournent : la plupart des bugs de fenêtre demandent un Close/Stop/cancel pendant les opérations" });
  if (!loops) advice.push({ en: "the window runs once per test: repeat it in rounds (fresh object per round) so each seed tries it many times", fr: "la fenêtre ne s'exécute qu'une fois par test : répétez-la en tours (objet neuf à chaque tour) pour que chaque seed l'essaie souvent" });
  if (!watchdog) advice.push({ en: "no watchdog: a hang only shows as the 120 s test timeout; add one that dumps stacks and fails with HANG", fr: "pas de chien de garde : un blocage ne se voit qu'au timeout de 120 s ; ajoutez-en un qui imprime les piles et échoue avec HANG" });
  return { tests: fns.length, goroutines: gos, closes, rounds: loops, watchdog, advice };
}

/** plan(family, seeds) -> [{ schedule, seeds: "a..b", n, args }] with exactly `seeds` runs in total */
export function plan(famId, total = 60) {
  const fam = FAMILIES.find((f) => f.id === famId); if (!fam) throw new Error(`no family ${famId}`);
  const parts = fam.plan.map(([s, share]) => ({ schedule: s, n: Math.floor(share * total) }));
  let left = total - parts.reduce((a, p) => a + p.n, 0); for (let i = 0; left > 0; i = (i + 1) % parts.length, left--) parts[i].n++;
  return parts.filter((p) => p.n > 0).map((p) => ({ schedule: p.schedule, n: p.n, seeds: `1..${p.n}`, args: SCHEDULES[p.schedule].args }));
}

export const fill = (tpl, h) => String(tpl).replace(/\{fn\}/g, h?.fn || "this code path").replace(/\{where\}/g, h?.where || "see the trace");
