// Pure parsers of exhumo's files (no vscode import: unit-tested in plain Node).
//   results.jsonl          -> SeedResult[]
//   explain report.json    -> Finding[] (root cause, interfering goroutines, essential preemption sites)
//   Go test source         -> TestFunc[]
//   frame strings          -> project file:line, through the go.mod module path

export interface SeedResult {
  seed: number; rep: number; clock: string; status: "ok" | "FAIL" | "TOUT" | string; match: boolean; hash: string;
  exit: number | null; sig: string | null; tests: string[]; secs?: number; vms?: number; output?: string;
}

/** results.jsonl (one JSON object per line; header/end lines without a seed are skipped; bad lines are reported) */
export function parseResults(text: string): { results: SeedResult[]; errors: string[] } {
  const results: SeedResult[] = [], errors: string[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    let o: any;
    try { o = JSON.parse(line); } catch { errors.push(`line ${i + 1}: not JSON`); return; }
    if (typeof o !== "object" || o === null || o.seed === undefined) return;
    const clock = o.clock ?? "exhumo-clock-1";
    results.push({ seed: +o.seed, rep: +(o.rep || 0), clock, status: String(o.status), match: o.match === undefined ? o.status !== "ok" : !!o.match, hash: String(o.hash ?? ""),
      exit: o.exit ?? null, sig: o.sig ?? null, tests: Array.isArray(o.tests) ? o.tests.map(String) : [], secs: o.secs, vms: o.vms, output: o.output });
  });
  return { results, errors };
}

/** the failing seeds of a hunt (first repetition only), in seed order */
export const failingSeeds = (rs: SeedResult[]) => rs.filter((r) => !r.rep && r.match).sort((a, b) => a.seed - b.seed);

/** the first seed where `test` failed, if any */
export function firstFailureOf(rs: SeedResult[], test?: string): SeedResult | undefined {
  return failingSeeds(rs).find((r) => !test || r.tests.includes(test));
}

export interface GoModule { module: string; dir: string; }
export interface Location { fn: string | null; path: string; line: number; file?: string; }

/** "pkg.Fn ./example.com/mod/pkg/file.go:35" (or without the function) -> the file inside a known module */
export function locate(where: string, mods: GoModule[], join: (a: string, b: string) => string, exists: (p: string) => boolean): Location | null {
  const m = String(where || "").match(/^(?:(\S+)\s+)?(\S+?):(\d+)$/);
  if (!m) return null;
  const fn = m[1] || null, path = m[2].replace(/^\.\//, ""), line = +m[3];
  const sorted = [...mods].sort((a, b) => b.module.length - a.module.length);
  for (const { module, dir } of sorted) {
    if (path.startsWith(module + "/")) {
      const file = join(dir, path.slice(module.length + 1));
      if (exists(file)) return { fn, path, line, file };
    }
  }
  return { fn, path, line };
}

export type FindingKind = "root-cause" | "interloper" | "preemption" | "resume";
export interface Finding { kind: FindingKind; file: string; line: number; message: string; hint: string; seed: number; read?: number; }

const fnShort = (f: string | null) => String(f || "").replace(/^.*\//, "");
const whoList = (w: string[]) => (w.length > 3 ? `${w.slice(0, 3).join(", ")} +${w.length - 3} more` : w.join(", "));

/** the race explain's root cause rests on (report.rootCause.raceKey), else the one most essential jumps agree on */
export function pickRace(report: any): { n: number; victim: any; interlopers: any[]; resumes: any; read: number } | null {
  const races = new Map<string, any>();
  for (const e of report?.essential || []) {
    if (!e.race) continue;
    const k = e.race.victim.where + " || " + e.race.interlopers.map((x: any) => x.where).join(" ; ");
    if (!races.has(k)) races.set(k, { n: 0, ...e.race, read: e.read, key: k });
    races.get(k).n++;
  }
  const key = report?.rootCause?.raceKey;
  return (key && races.get(key)) || [...races.values()].sort((a, b) => b.n - a.n)[0] || null;
}
/** the "fn path:line" of the race that matches explain's root-cause location (a non-test site), if any */
function rootCauseWhere(report: any, race: any): string | null {
  const rc = report?.rootCause, l = rc?.location;
  if (!l || rc.uncertain || !race) return null;
  const ws = [race.victim?.where, race.resumes?.where, ...(race.interlopers || []).map((x: any) => x.where)].filter(Boolean);
  return ws.find((w: string) => { const m = /^(\S+)\s+(\S+?):(\d+)$/.exec(w); return !!m && m[1] === l.fn && +m[3] === l.line && m[2].endsWith(l.file); }) || null;
}

/**
 * explain's report.json -> what to show in the editor:
 * - root-cause: where the victim goroutine is preempted / switched out (the line to look at first)
 * - interloper: code the other goroutines run before the victim resumes
 * - preemption: project frames of the thread at each essential clock jump (the preemption sites that matter)
 * Only lines inside the project's modules are returned; one finding per (file, line, kind).
 */
export function explainFindings(report: any, loc: (where: string) => Location | null): Finding[] {
  const out: Finding[] = [], seen = new Set<string>();
  const seed = +report?.seed;
  const test = String(report?.sig || "").split("|")[1] || report?.sig || "the failure";
  const add = (f: Finding) => { const k = `${f.kind}|${f.file}|${f.line}`; if (seen.has(k)) return; seen.add(k); out.push(f); };
  const race = pickRace(report);
  const ess = report?.essential || [];
  if (race) {
    const v = race.victim, l = loc(v.where);
    const how = v.how === "PREEMPTED" ? "preempted" : "switched out";
    const others = race.interlopers.map((i: any) => `${whoList(i.who)} run ${fnShort(loc(i.where)?.fn || i.where)}`).join("; ");
    // explain's root cause is never the test's own code: when the victim is interrupted in a _test.go file, the root
    // cause is the non-test code it was running (rootCause.basis "shared"), or the location is uncertain
    const rcw = rootCauseWhere(report, race), lr = rcw ? loc(rcw) : null;
    const testFrame = (x: Location | null) => !!x?.file && /_test\.go$/.test(x.file);
    if (lr?.file && rcw !== v.where) add({ kind: "root-cause", file: lr.file, line: lr.line, seed, read: v.read,
      message: `Exhumo root cause of ${test} (seed ${seed}): ${v.who} is ${how} in its calls to ${fnShort(lr.fn || rcw)}, and before it runs again other goroutines run it too (${others}). Without the essential clock jumps ${v.who} is not interrupted there and the test passes.`,
      hint: `◀ seed ${seed}: ${v.who} ${how} in this code (root cause)` });
    else if (l?.file && (report?.rootCause?.uncertain || testFrame(l))) add({ kind: "preemption", file: l.file, line: l.line, seed, read: v.read,
      message: `Exhumo (seed ${seed}): ${v.who} is ${how} here, in test code; the root-cause location is uncertain (see the explain report's candidates).`,
      hint: `◀ seed ${seed}: ${v.who} ${how} here (location uncertain)` });
    else if (l?.file) add({ kind: "root-cause", file: l.file, line: l.line, seed, read: v.read,
      message: `Exhumo root cause of ${test} (seed ${seed}): ${v.who} is ${how} here${others ? `, and before it runs again ${others}` : ""}. ${race.n} of ${ess.length} essential clock jumps lead to this split; without them ${v.who} is not interrupted here and the test passes.`,
      hint: `◀ seed ${seed}: ${v.who} ${how} here (root cause)` });
    for (const i of race.interlopers) {
      const li = loc(i.where);
      if (li?.file) add({ kind: "interloper", file: li.file, line: li.line, seed, message: `Exhumo (seed ${seed}): ${whoList(i.who)} run${i.who.length === 1 ? "s" : ""} here while ${v.who} is ${how} at ${fnShort(l?.fn || v.where)}.`, hint: `◀ seed ${seed}: ${whoList(i.who)} run${i.who.length === 1 ? "s" : ""} here meanwhile` });
    }
    if (race.resumes) { const lr = loc(race.resumes.where); if (lr?.file) add({ kind: "resume", file: lr.file, line: lr.line, seed, message: `Exhumo (seed ${seed}): ${v.who} resumes here, too late.`, hint: `◀ seed ${seed}: ${v.who} resumes here` }); }
  }
  for (const e of ess) {
    // the frame chain of the thread at the jump: report the innermost frame inside the project
    for (const f of e.frames || []) {
      const lf = loc(`${f.fn} ${f.fl}`);
      if (lf?.file) { add({ kind: "preemption", file: lf.file, line: lf.line, seed, read: e.read,
        message: `Exhumo (seed ${seed}): essential preemption site, clock read #${e.read} (${e.why}). Without this clock jump the run ${e.passStatus === "ok" ? "passes" : "ends differently"}.`,
        hint: `◀ seed ${seed}: essential preemption at read #${e.read}` }); break; }
    }
  }
  return out;
}

export interface TestFunc { name: string; line: number; }
/** Go test functions: func TestXxx(t *testing.T) at the start of a line (0-based line numbers) */
export function findGoTests(src: string): TestFunc[] {
  const out: TestFunc[] = [];
  src.split(/\r?\n/).forEach((l, i) => {
    const m = l.match(/^func\s+(Test[A-Z0-9_]\w*|Test)\s*\(\s*\w+\s+\*testing\.T\s*\)/);
    if (m) out.push({ name: m[1], line: i });
  });
  return out;
}

/** go.mod text -> module path */
export const moduleOf = (gomod: string) => (gomod.match(/^module\s+"?([^"\s]+)"?/m) || [])[1] || null;

export interface Verify { verdict: string; fixedRuns: number; fixedFailing: number[]; buggyFailing: number[]; pLuck: number | null; created: string; }
export function parseVerify(text: string): Verify | null {
  let v: any; try { v = JSON.parse(text); } catch { return null; }
  if (!v || typeof v.verdict !== "string") return null;
  return { verdict: v.verdict, fixedRuns: v.fixed?.runs ?? 0, fixedFailing: v.fixed?.failing ?? [], buggyFailing: v.buggy?.failingSeeds ?? [], pLuck: v.pAllPassByChance ?? null, created: v.created ?? "" };
}
/** status bar text for a fix check */
export function verifyLabel(v: Verify): string {
  if (v.verdict === "fixed") return `$(pass) Exhumo: fixed, ${v.fixedFailing.length}/${v.fixedRuns} fail`;
  if (v.verdict === "not-fixed") return `$(error) Exhumo: NOT fixed, ${v.fixedFailing.length}/${v.fixedRuns} fail`;
  return `$(question) Exhumo: fix check inconclusive`;
}
