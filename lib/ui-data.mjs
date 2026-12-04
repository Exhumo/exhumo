// Read-only model of a project's .exhumo/ work dirs for `exhumo ui`: hunts (run.json + results.jsonl), replays,
// explain reports (report.json + explain.txt), fix checks (verify.json), flaky reports (flaky.json), goroutine
// recordings (recording-<seed>.json), proof bundles (manifest.json with a proof schema) and capsules (exhumo.capsule:
// *.capsule, capsule.exh, capsule/capsule.json; lib/capsule.mjs reads their headers only). Nothing here writes or runs
// anything: it only reads files under the root, and every id it hands out is a path relative to the root.
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative, resolve, sep, dirname, basename, isAbsolute } from "node:path";
import { replayCommand, readResults, CMD } from "./hunt.mjs";
import * as CAP from "./capsule.mjs";
import { pickRaceGroup, rootCause as rootCauseOf } from "./agent.mjs";

const SKIP = new Set(["node_modules", ".git", "vendor", "out", "snap", "build", "tools"]);
const readJson = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const mtime = (f) => { try { return statSync(f).mtimeMs; } catch { return 0; } };
const q = (s) => (/^[\w@%+=:,./-]+$/.test(String(s)) ? String(s) : `'${String(s).replace(/'/g, `'\\''`)}'`);

/** -> null for a hunt, else what made this run dir: "certify", "verify-fix" or "baseline" (flaky's chaos-0 run) */
export function internalRun(d, names = new Set()) {
  const b = basename(d), parent = dirname(d), pb = basename(parent), gp = dirname(parent), gpb = basename(gp);
  if (b === "baseline-chaos0") return "baseline";
  // the schedule probe of certify and verify-fix (lib/cert-probe.mjs) runs in <out>/probe/<schedule>; the probed
  // buggy runs in <out>/buggy-probed: part of that certificate or fix check, never a hunt
  const isCert = (x, xb) => /^cert-\d/.test(xb) || existsSync(join(x, "certificate.json"));
  const isVerify = (x, xb) => /^verify-\d/.test(xb) || existsSync(join(x, "verify.json"));
  if (/^selfcheck-/.test(b) || isCert(parent, pb) || (pb === "probe" && isCert(gp, gpb))) return "certify";
  if ((["buggy", "fixed", "buggy-probed"].includes(b) && (/^verify-/.test(pb) || existsSync(join(parent, "verify.json")))) || (pb === "probe" && isVerify(gp, gpb))) return "verify-fix";
  if ((b === "buggy" || b === "fixed") && existsSync(join(parent, "summary.md")) && existsSync(join(parent, "images"))) return "certify";
  if (pb === "probe" && existsSync(join(gp, "summary.md")) && existsSync(join(gp, "images"))) return "certify";
  return null;
}

export class Workspace {
  constructor(root) { this.root = resolve(root); this.cache = null; this.CAP = CAP; }
  rel(p) { const r = relative(this.root, p); return r.split(sep).join("/"); }
  /** an id from the client -> absolute path, only if it stays inside the root */
  abs(id) {
    const p = resolve(this.root, String(id || "").replace(/^\/+/, ""));
    if (p !== this.root && !p.startsWith(this.root + sep)) throw Object.assign(new Error("outside the project"), { status: 403 });
    return p;
  }
  /** printed paths: relative to the root when inside it (what a person would type from the project directory) */
  show(p) { if (!p) return p; const r = relative(this.root, p); return r && !r.startsWith("..") && !isAbsolute(r) ? r.split(sep).join("/") : p; }

  /** every .exhumo directory under the root (depth 3), the root's own first */
  workDirs() {
    const found = [];
    const walk = (d, depth) => {
      let ents; try { ents = readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (!e.isDirectory()) continue;
        if (e.name === ".exhumo") found.push(join(d, e.name));
        else if (depth < 3 && !e.name.startsWith(".") && !SKIP.has(e.name)) walk(join(d, e.name), depth + 1);
      }
    };
    walk(this.root, 0);
    return found;
  }

  scan() {
    const items = { hunts: [], replays: [], explains: [], verifies: [], flaky: [], recordings: [], bundles: [], capsules: [], certificates: [], internal: [] };
    const visit = (d, depth) => {
      let ents; try { ents = readdirSync(d, { withFileTypes: true }); } catch { return; }
      const names = new Set(ents.map((e) => e.name));
      if (names.has("run.json") && (names.has("results.jsonl") || names.has("replay.jsonl"))) {
        const h = this.huntSummary(d, names.has("replay.jsonl") && !names.has("results.jsonl"));
        // the runs certify, verify-fix and flaky make for themselves (buggy/fixed builds, self-checks, the chaos-0
        // baseline) are not hunts: they are listed apart and never counted as hunts, failing seeds or incidents
        if (h) { const inner = internalRun(d, names); if (inner) items.internal.push({ ...h, internal: inner }); else (h.kind === "replay" ? items.replays : items.hunts).push(h); }
      }
      if (names.has("certificate.json")) { const c = this.certSummary(d); if (c) items.certificates.push(c); }
      if (names.has("report.json") && names.has("explain.txt")) items.explains.push(this.explainSummary(d));
      if (names.has("verify.json")) { const v = this.verifySummary(d); if (v) items.verifies.push(v); }
      if (names.has("flaky.json")) { const f = readJson(join(d, "flaky.json")); if (f) items.flaky.push({ id: this.rel(d), created: mtime(join(d, "flaky.json")), flaky: (f.flaky || []).map((t) => ({ pkg: t.pkg, test: t.test, failSeeds: t.failSeeds, runs: t.runs, hunt: t.huntDir ? this.rel(t.huntDir) : null })), broken: (f.broken || []).length, packages: (f.packages || []).length, seeds: f.seeds }); }
      if (names.has("manifest.json")) { const m = readJson(join(d, "manifest.json")); if (m && /proof/.test(String(m.schema))) items.bundles.push({ id: this.rel(d), created: Date.parse(m.created) || mtime(join(d, "manifest.json")), tests: (m.tests || []).map((t) => ({ test: t.test, pkg: t.pkg, found: t.found, seed: t.seed, hash: t.hash })) }); }
      for (const e of ents) if (e.isFile() && /^recording-\d+\.json$/.test(e.name)) items.recordings.push(this.recordingSummary(join(d, e.name)));
      for (const e of ents) if (e.isFile() && (/\.capsule$/.test(e.name) || e.name === "capsule.exh" || (e.name === "capsule.json" && basename(d) === "capsule"))) { const c = this.capsuleSummary(join(d, e.name)); if (c) items.capsules.push(c); }
      if (depth < 5) for (const e of ents) if (e.isDirectory() && !SKIP.has(e.name)) visit(join(d, e.name), depth + 1);
    };
    for (const w of this.workDirs()) visit(w, 0);
    for (const k of Object.keys(items)) items[k].sort((a, b) => (b.created || 0) - (a.created || 0));
    // links: explain -> hunt, verify -> hunt, recording -> hunt
    for (const x of items.explains) x.hunt = this.linkHunt(items.hunts, x);
    for (const v of items.verifies) v.hunt = v.fromHunt && items.hunts.find((h) => h.id === v.fromHunt) ? v.fromHunt : null;
    // capsule -> the hunt (or replay) of the same image whose seed it holds
    for (const c of items.capsules) c.hunt = [...items.hunts, ...items.replays].find((h) => h.initrdSha && c.image.startsWith(h.initrdSha) && h.ribbon.some(([sd]) => sd === c.seed))?.id ?? null;
    for (const c of items.certificates) c.hunt = items.hunts.find((h) => h.initrdSha && c.buggySha && c.buggySha.startsWith(h.initrdSha))?.id ?? null;
    return { root: this.root, name: basename(this.root), ...items };
  }

  /** a certificate (exhumo certify): its verdict and counts, for the Runs page and the dashboard */
  certSummary(d) {
    const c = readJson(join(d, "certificate.json")); if (!c?.claim) return null;
    const sha = (x) => String(x?.sha256 || "").replace(/^sha256:/, "");
    return { id: this.rel(d), created: Date.parse(c.created) || mtime(join(d, "certificate.json")), level: c.claim.level, proven: c.claim.level === "fixed", test: c.subject?.test || null,
      buggy: `${c.claim.buggyFail}/${c.claim.buggyRuns}`, fixed: `${c.claim.fixedFail}/${c.claim.fixedRuns}`, statement: c.claim.statement || null, buggySha: sha(c.images?.buggy), fixedSha: sha(c.images?.fixed) };
  }

  huntSummary(d, isReplay) {
    const run = readJson(join(d, "run.json")); if (!run) return null;
    const sum = readJson(join(d, "summary.json")) || {};
    let rs = []; try { rs = readResults(join(d, isReplay ? "replay.jsonl" : "results.jsonl")); } catch {}
    const r0 = rs.filter((r) => !r.rep).sort((a, b) => a.seed - b.seed);
    const tests = [...new Set(r0.flatMap((r) => r.tests || []))];
    const parent = basename(dirname(d));
    const kind = isReplay ? "replay" : /^verify-/.test(basename(dirname(d))) ? `verify-${basename(d)}` : "hunt";
    return {
      id: this.rel(d), kind, label: run.label || basename(run.initrd || d).replace(/\.cpio\.gz$/, ""), created: Date.parse(run.created) || mtime(join(d, "run.json")),
      seeds: run.seeds, clock: run.clock || run.params?.clock, params: run.params, args: run.args, initrd: this.show(run.initrd), initrdSha: run.initrdSha,
      runs: r0.length, fail: r0.filter((r) => r.status !== "ok").length, matched: r0.filter((r) => r.match).length, tests,
      ribbon: r0.map((r) => [r.seed, r.status === "ok" ? (r.match ? "m" : "p") : r.status === "TOUT" ? "t" : "f"]),
      state: sum.state || null, parent,
    };
  }

  capsuleSummary(f) {
    if (!this.CAP) return null;
    const v = this.CAP.readHeader(f); if (!v) return null;
    const p = v.run?.params || {};
    return { id: this.rel(f), created: Date.parse(v.created) || mtime(f), format: v.format, title: v.title, seed: v.run?.seed, hash: v.expected?.hash, status: v.expected?.status, sig: v.expected?.sig || null,
      clock: p.smp ? "exhumo-smp-1" : p.clock, mode: p.mode, image: v.image?.sha256 || "", runtime: v.image?.runtime?.lang || null, seeds: (v.seeds || []).length, snapshots: v.snapshots?.points?.length || 0,
      browser: v.browser ? !!v.browser.replay : v.format === "exhumo.capsule/1", source: v.source?.kind || null, viewer: existsSync(join(dirname(f), basename(f) === "capsule.json" ? ".." : ".", "index.html")) ? this.rel(join(dirname(f), basename(f) === "capsule.json" ? ".." : ".", "index.html")) : null };
  }
  /** a capsule in full (exhumo capsule inspect --json) */
  capsule(id) {
    const f = this.abs(id); if (!this.CAP || !existsSync(f)) return null;
    try { return { ...this.CAP.inspect(this.CAP.openCapsule(f)), path: this.rel(f) }; } catch (e) { return { path: this.rel(f), error: e.message }; }
  }

  /** a hunt (or replay) dir in full: results, replay commands, and what else refers to it */
  hunt(id) {
    const d = this.abs(id); const all = this.scan();
    const h = [...all.hunts, ...all.replays, ...all.internal].find((x) => x.id === this.rel(d)); if (!h) return null;
    const run = readJson(join(d, "run.json")); const isReplay = h.kind === "replay";
    const rs = readResults(join(d, isReplay ? "replay.jsonl" : "results.jsonl")).sort((a, b) => a.seed - b.seed || (a.rep || 0) - (b.rep || 0));
    const initrd = this.show(run.initrd);
    const results = rs.map((r) => ({ seed: r.seed, rep: r.rep || 0, status: r.status, match: r.match, hash: r.hash, exit: r.exit, sig: r.sig, tests: r.tests || [], secs: r.secs, vms: r.vms, last: r.last,
      hasOutput: existsSync(join(d, "out", `seed-${r.seed}${r.rep ? `-r${r.rep}` : ""}.txt`)),
      replay: replayCommand(initrd, r.seed, run.params, run.args || [], r.hash),
      replayFrom: `${CMD} replay --from ${q(h.id)} --seed ${r.seed} --expect ${r.hash}`,
      explain: r.status !== "ok" && run.params?.mode !== "fork" ? `${CMD} explain --from ${q(h.id)} --seed ${r.seed}` : null,
      record: r.status !== "ok" && run.params?.mode !== "fork" ? `${CMD} record --from ${q(h.id)} --seed ${r.seed}` : null,
    }));
    const failing = results.filter((r) => r.match && !r.rep).map((r) => r.seed);
    const verifyCmd = failing.length && !isReplay ? `${CMD} verify-fix ${q(initrd)} <fixed initrd> --from ${q(h.id + "/results.jsonl")} -- ${(run.args || []).map(q).join(" ")}` : null;
    return { ...h, run: { ...run, initrd }, results, failing, verifyCmd,
      explains: all.explains.filter((x) => x.hunt === h.id), recordings: all.recordings.filter((x) => x.hunt === h.id), verifies: all.verifies.filter((v) => v.hunt === h.id) };
  }

  /** the guest output of one seed (out/seed-N.txt), only inside a hunt dir */
  output(id, seed, rep = 0) {
    const d = this.abs(id); const f = join(d, "out", `seed-${+seed}${+rep ? `-r${+rep}` : ""}.txt`);
    if (!existsSync(join(d, "run.json")) || !existsSync(f)) return null;
    return readFileSync(f, "utf8");
  }

  explainSummary(d) {
    const r = readJson(join(d, "report.json")) || {}; const src = readJson(join(d, "source.json"));
    const race = pickRace(r);
    // where to look: the report's root cause (never a test assertion or the test harness), same as the agent format
    let rc = null; try { rc = rootCauseOf(r, { cwd: dirname(dirname(d)) }) || r.rootCause || null; } catch { rc = r.rootCause || null; }
    const rcWhere = (l) => (l?.fn && l.file ? `${l.fn} ${l.file}:${l.line}` : null);
    // uncertain: the first candidate (a non-test site when there is one), flagged
    const site = rc?.location ? this.locateRc(rc.location, race) : rc?.uncertain && rc.candidates?.[0] ? this.locateRc(rc.candidates[0], race) : null;
    const victim = race?.victim ? { ...race.victim, ...this.locate(race.victim.where), ...(site || {}), ...(rc?.uncertain ? { uncertain: true } : {}) } : rc?.kind === "data-race" && site ? { who: rc.access?.goroutine != null ? String(rc.access.goroutine) : null, how: "data-race", ...(rc.other?.goroutine != null ? { otherWho: String(rc.other.goroutine) } : {}), ...site } : null;
    const rootCause = rc ? { kind: rc.kind, uncertain: !!rc.uncertain, basis: rc.basis || null, ...(site || {}), candidates: (rc.candidates || []).slice(0, 4).map((l) => ({ ...this.locateRc(l, race), where: rcWhere(l) })) } : null;
    return { id: this.rel(d), created: Date.parse(src?.created) || mtime(join(d, "report.json")), seed: r.seed, sig: r.sig, plain: r.needsPreemption === false && rc?.kind !== "data-race", dataRace: rc?.kind === "data-race",
      from: src?.from ? this.rel(src.from) : null, hash: src?.hash || null, victim, rootCause, raceRead: race?.read ?? null, essential: (r.essential || []).length, runs: r.runs, secs: r.secs };
  }
  /** a rootCause() location -> the same shape as locate(): the original "fn path:line" of the report when it has one */
  locateRc(l, race) {
    const ws = [race?.victim?.where, race?.resumes?.where, ...(race?.interlopers || []).map((x) => x.where)].filter(Boolean);
    const w = ws.find((x) => { const m = /^(\S+)\s+(\S+?):(\d+)$/.exec(x); return m && m[1] === l.fn && +m[3] === l.line && m[2].endsWith(l.file); });
    const w2 = w || l.where || `${l.fn} ${l.file}:${l.line}`;
    const r = { where: w2, ...this.locate(w2) };
    return r.file ? r : { ...r, fn: l.fn, line: l.line, path: r.path || l.file };
  }
  linkHunt(hunts, x) {
    if (x.from && hunts.some((h) => h.id === x.from)) return x.from;
    // reports from before source.json: the newest hunt in the same work dir where that seed failed with that test
    const test = (String(x.sig || "").match(/--- FAIL: (\S+)/) || [])[1];
    const wd = x.id.split("/.exhumo/")[0] + "/.exhumo";
    const c = hunts.filter((h) => (h.id.startsWith(wd + "/") || x.id.startsWith(".exhumo/") && h.id.startsWith(".exhumo/")) && h.ribbon.some(([s, k]) => s === x.seed && k !== "p") && (!test || h.tests.includes(test)));
    return c[0]?.id || null;
  }
  explain(id) {
    const d = this.abs(id); if (!existsSync(join(d, "report.json"))) return null;
    const r = readJson(join(d, "report.json")); const s = this.explainSummary(d);
    const loc = (w) => (w ? { where: w, ...this.locate(w) } : null);
    const ess = (r.essential || []).map((e) => ({ read: e.read, why: e.why, tid: e.tid, comm: e.comm, passStatus: e.passStatus, passSig: e.passSig, divergeAt: e.divergeAt, afterLine: e.afterLine,
      frames: (e.frames || []).map((f) => ({ fn: f.fn, fl: f.fl, ...this.locate(`${f.fn} ${f.fl}`) })),
      race: e.race ? { victim: { ...e.race.victim, ...this.locate(e.race.victim.where) }, interlopers: e.race.interlopers.map((x) => ({ who: x.who, ...loc(x.where) })), resumes: e.race.resumes ? { ...e.race.resumes, ...this.locate(e.race.resumes.where) } : null } : null,
      failSide: (e.failSide || []).slice(0, 16), passSide: (e.passSide || []).slice(0, 16), outDiff: e.outDiff, crashFail: e.crashFail, crashPass: e.crashPass }));
    const all = this.scan(); s.hunt = this.linkHunt(all.hunts, s);
    return { ...s, report: { seed: r.seed, sig: r.sig, jumpsBefore: r.jumpsBefore, jumpsAfter: r.jumpsAfter, fixed: r.fixed, fixedUntil: r.fixedUntil, min: r.min, runs: r.runs, secs: r.secs, budgetHit: r.budgetHit, needsPreemption: r.needsPreemption, text: r.text },
      race: pickRace(r) ? { n: pickRace(r).n, of: (r.essential || []).length } : null, essential: ess, text: readFileSync(join(d, "explain.txt"), "utf8") };
  }

  verifySummary(d) {
    const v = readJson(join(d, "verify.json")); if (!v) return null;
    let fromHunt = null;
    if (v.from) { const f = resolve(v.from); fromHunt = this.rel(f.endsWith("results.jsonl") ? dirname(f) : f); }
    return { id: this.rel(d), created: Date.parse(v.created) || mtime(join(d, "verify.json")), verdict: v.verdict, fixedRuns: v.fixed?.runs, fixedFailing: v.fixed?.failing || [], buggyFailing: v.buggy?.failingSeeds || [], pLuck: v.pAllPassByChance, fromHunt, fixedInitrd: this.show(v.fixedInitrd), buggyInitrd: this.show(v.buggyInitrd) };
  }
  /** a fix check with everything a proof needs: the hunt it checks, its explain report and the failing output */
  verify(id) {
    const d = this.abs(id); const v = readJson(join(d, "verify.json")); if (!v) return null;
    const s = this.verifySummary(d); const all = this.scan(); s.hunt = all.hunts.some((h) => h.id === s.fromHunt) ? s.fromHunt : null;
    const hunt = s.hunt ? this.hunt(s.hunt) : null;
    const seed = v.buggy?.failingSeeds?.[0];
    const first = hunt?.results.find((r) => r.seed === seed && !r.rep);
    const tail = hunt && seed !== undefined ? (this.output(hunt.id, seed) || "").split(/\r?\n/).filter((l) => l && !/^\[\s*\d/.test(l)).slice(-14).join("\n") : "";
    const ex = hunt?.explains?.[0] || null;
    return { ...s, v: { ...v, buggyInitrd: this.show(v.buggyInitrd), fixedInitrd: this.show(v.fixedInitrd), from: v.from ? this.show(v.from) : null, fixed: { ...v.fixed, results: this.show(v.fixed?.results) } },
      huntInfo: hunt ? { id: hunt.id, label: hunt.label, tests: hunt.tests, seeds: hunt.seeds, runs: hunt.runs, initrdSha: hunt.initrdSha, goVersion: hunt.run.goVersion ?? null, engine: hunt.run.engine, params: hunt.run.params, created: hunt.run.created } : null,
      first: first ? { seed: first.seed, hash: first.hash, replay: first.replay, tests: first.tests } : null, tail, explain: ex };
  }

  recordingSummary(f) {
    const D = readJson(f) || {}; const d = dirname(f);
    return { id: this.rel(f), hunt: existsSync(join(d, "run.json")) ? this.rel(d) : (D.source?.hunt ? this.rel(D.source.hunt) : null), created: mtime(f), seed: D.seed, name: D.name, hash: D.final?.hash, status: D.final?.status, sig: D.final?.sig, probes: (D.probes || []).length, sameAsHunt: D.source?.expect ? D.source.expect === D.final?.hash : null, Vend: D.final?.Vend };
  }
  recording(id) {
    const f = this.abs(id); if (!/^recording-\d+\.json$/.test(basename(f)) || !existsSync(f)) return null;
    const D = readJson(f); if (!D) return null;
    // where each frame's file is in the project (for links), computed once
    D.local = D.frames.map((s) => { const [fn, at] = s.split("\t"); const l = this.locate(`${fn} ${at}`); return l.file ? [l.file, l.line, l.abs] : null; });
    if (D.source) D.source = { hunt: D.source.hunt ? this.rel(D.source.hunt) : null, expect: D.source.expect };
    return D;
  }

  bundle(id) {
    const d = this.abs(id); const m = readJson(join(d, "manifest.json")); if (!m || !/proof/.test(String(m.schema))) return null;
    return { id: this.rel(d), manifest: m, hasProofHtml: existsSync(join(d, "proof.html")) };
  }

  // ---- source mapping: "pkg.Fn ./example.com/mod/pkg/file.go:35" -> the file in the project, if it is there
  modules() {
    if (this._mods) return this._mods;
    const mods = [];
    const walk = (d, depth) => {
      let ents; try { ents = readdirSync(d, { withFileTypes: true }); } catch { return; }
      if (ents.some((e) => e.isFile() && e.name === "go.mod")) { const m = (readFileSync(join(d, "go.mod"), "utf8").match(/^module\s+(\S+)/m) || [])[1]; if (m) mods.push({ module: m.replace(/^"|"$/g, ""), dir: d }); }
      if (depth < 4) for (const e of ents) if (e.isDirectory() && !e.name.startsWith(".") && !SKIP.has(e.name) && e.name !== "testdata") walk(join(d, e.name), depth + 1);
    };
    walk(this.root, 0);
    // a module above the root (the UI was started in a package directory)
    let up = this.root; for (let i = 0; i < 6; i++) { const p = dirname(up); if (p === up) break; up = p; if (existsSync(join(up, "go.mod"))) { const m = (readFileSync(join(up, "go.mod"), "utf8").match(/^module\s+(\S+)/m) || [])[1]; if (m) mods.push({ module: m, dir: up }); break; } }
    mods.sort((a, b) => b.module.length - a.module.length);
    return (this._mods = mods);
  }
  locate(where) { return locateIn(this.modules(), where, this.root); }
}

/** "fn ./path/file.go:35" (or "path/file.go:35") -> { fn, path, line, file (project-relative), abs } */
export function locateIn(mods, where, root) {
  const m = String(where || "").match(/^(?:(\S+)\s+)?(\S+?):(\d+)$/);
  if (!m) return { fn: where || null };
  const fn = m[1] || null, path = m[2].replace(/^\.\//, ""), line = +m[3];
  for (const { module, dir } of mods) {
    if (path === module || path.startsWith(module + "/")) {
      const abs = join(dir, path.slice(module.length + 1));
      if (existsSync(abs)) return { fn, path, line, file: relative(root, abs).split(sep).join("/"), abs };
    }
  }
  return { fn, path, line };
}

/** the race the explain report's root cause rests on (lib/agent.mjs pickRaceGroup, as in its text rendering):
 *  { n, read, victim, interlopers, resumes } */
export function pickRace(r) {
  const g = pickRaceGroup(r || {});
  return g ? { n: g.n, read: g.e.read, ...g.e.race } : null;
}
