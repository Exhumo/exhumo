// Read-only view of a workspace folder's .exhumo/ dirs (plain Node fs; no vscode import, unit-tested).
import * as fs from "fs";
import * as path from "path";
import { parseResults, SeedResult, GoModule, moduleOf, locate, Location, parseVerify, Verify } from "./parsers";

export interface Hunt { dir: string; run: any; results: SeedResult[]; created: number; tests: string[]; }
export interface Explain { dir: string; report: any; source: any | null; created: number; }
export interface VerifyRec { dir: string; v: Verify; raw: any; created: number; }
export interface Recording { file: string; dir: string; seed: number; hash: string; created: number; }

const SKIP = new Set(["node_modules", ".git", "vendor", "out", "snap", "build", "testdata"]);
const readJson = (f: string) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
const mtime = (f: string) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };

export class ExhumoData {
  hunts: Hunt[] = []; explains: Explain[] = []; verifies: VerifyRec[] = []; recordings: Recording[] = []; modules: GoModule[] = [];
  constructor(public roots: string[]) {}

  load(): this {
    this.hunts = []; this.explains = []; this.verifies = []; this.recordings = []; this.modules = [];
    for (const r of this.roots) { for (const w of this.workDirs(r)) this.visit(w, 0); this.findModules(r, 0); }
    const by = (a: { created: number }, b: { created: number }) => b.created - a.created;
    this.hunts.sort(by); this.explains.sort(by); this.verifies.sort(by); this.recordings.sort(by);
    this.modules.sort((a, b) => b.module.length - a.module.length);
    return this;
  }
  private workDirs(root: string): string[] {
    const out: string[] = [];
    const walk = (d: string, depth: number) => {
      let ents: fs.Dirent[]; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (!e.isDirectory()) continue;
        if (e.name === ".exhumo") out.push(path.join(d, e.name));
        else if (depth < 3 && !e.name.startsWith(".") && !SKIP.has(e.name)) walk(path.join(d, e.name), depth + 1);
      }
    };
    walk(root, 0);
    return out;
  }
  private visit(d: string, depth: number) {
    let ents: fs.Dirent[]; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    const names = new Set(ents.map((e) => e.name));
    if (names.has("run.json") && names.has("results.jsonl")) {
      const run = readJson(path.join(d, "run.json"));
      if (run) { const { results } = parseResults(fs.readFileSync(path.join(d, "results.jsonl"), "utf8"));
        this.hunts.push({ dir: d, run, results, created: Date.parse(run.created) || mtime(path.join(d, "run.json")), tests: [...new Set(results.flatMap((r) => r.tests))] }); }
    }
    if (names.has("report.json") && names.has("explain.txt")) {
      const report = readJson(path.join(d, "report.json")); const source = readJson(path.join(d, "source.json"));
      if (report) this.explains.push({ dir: d, report, source, created: Date.parse(source?.created) || mtime(path.join(d, "report.json")) });
    }
    if (names.has("verify.json")) {
      const t = (() => { try { return fs.readFileSync(path.join(d, "verify.json"), "utf8"); } catch { return ""; } })();
      const v = parseVerify(t); if (v) this.verifies.push({ dir: d, v, raw: JSON.parse(t), created: Date.parse(v.created) || mtime(path.join(d, "verify.json")) });
    }
    for (const e of ents) {
      const m = e.isFile() && e.name.match(/^recording-(\d+)\.json$/);
      if (m) { const f = path.join(d, e.name); let hash = ""; try { hash = (fs.readFileSync(f, "utf8").match(/"final":\{"hash":"([0-9a-f]+)"/) || [])[1] || ""; } catch {}
        this.recordings.push({ file: f, dir: d, seed: +m[1], hash, created: mtime(f) }); }
    }
    if (depth < 5) for (const e of ents) if (e.isDirectory() && !SKIP.has(e.name)) this.visit(path.join(d, e.name), depth + 1);
  }
  private findModules(d: string, depth: number) {
    let ents: fs.Dirent[]; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    if (ents.some((e) => e.isFile() && e.name === "go.mod")) { const m = moduleOf(fs.readFileSync(path.join(d, "go.mod"), "utf8")); if (m) this.modules.push({ module: m, dir: d }); }
    if (depth < 4) for (const e of ents) if (e.isDirectory() && !e.name.startsWith(".") && !SKIP.has(e.name)) this.findModules(path.join(d, e.name), depth + 1);
  }

  locate(where: string): Location | null { return locate(where, this.modules, path.join, (p) => fs.existsSync(p)); }

  /** the newest hunt where `test` failed (any test when undefined), with that failing seed */
  failingHunt(test?: string): { hunt: Hunt; seed: SeedResult } | null {
    for (const h of this.hunts) {
      if (/^verify-/.test(path.basename(path.dirname(h.dir)))) continue; // the fixed/buggy runs of a fix check
      const s = h.results.filter((r) => !r.rep && r.match && (!test || r.tests.includes(test))).sort((a, b) => a.seed - b.seed)[0];
      if (s) return { hunt: h, seed: s };
    }
    return null;
  }
  /** the hunt an explain report belongs to: source.json, else the newest hunt where that seed failed with that test */
  huntOfExplain(x: Explain): Hunt | null {
    if (x.source?.from) { const h = this.hunts.find((h) => path.resolve(h.dir) === path.resolve(x.source.from)); if (h) return h; }
    const test = (String(x.report.sig || "").match(/--- FAIL: (\S+)/) || [])[1];
    return this.hunts.find((h) => h.results.some((r) => r.seed === x.report.seed && r.match && (!test || r.tests.includes(test)))) || null;
  }
  /** newest explain report for a hunt's seed */
  explainFor(h: Hunt, seed: number): Explain | null { return this.explains.find((x) => x.report.seed === seed && this.huntOfExplain(x) === h) || null; }
  recordingFor(h: Hunt, seed: number): Recording | null { return this.recordings.find((r) => r.seed === seed && path.resolve(r.dir) === path.resolve(h.dir)) || null; }
  /** the module (dir + path) that contains a file */
  moduleOfFile(file: string): GoModule | null { return this.modules.find((m) => file.startsWith(m.dir + path.sep)) || null; }
}
