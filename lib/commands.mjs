// exhumo commands. Each returns a plain result object (printed as text or, with --json, as one JSON document)
// and an exit code. Used by bin/exhumo.mjs; the MCP server runs the CLI as subprocess jobs.
import { readFileSync, existsSync, writeFileSync, mkdirSync, statSync, renameSync } from "node:fs";
import { join, resolve, basename, relative, isAbsolute } from "node:path";
// paths inside the current directory are printed relative to it: shorter commands a person can copy
const rel = (p) => { const r = relative(process.cwd(), p); return r && !r.startsWith("..") && !isAbsolute(r) ? r : p; };
import { fileURLToPath } from "node:url";
import { neverFailedHints } from "./cli-spec.mjs";
import { build, goTestPackages, extractFromInitrd, elfInfo, raceToolchain, RACE_HINT, RACE_IGNORED, assertImageStarts, ImageStartError } from "./build.mjs";
import { startFailure } from "./hunt.mjs";
import { selectGo, goVersionOfImage } from "./gosdk.mjs";
import { firstFailure, failureLines, consoleSection, exitText } from "./console.mjs";
import { runSeeds, parseSeeds, engineParams, replayCommand, readResults, forkCollapseWarning, normClock, canonClock, CMD, DEFAULT_CLOCK, PARK_CLOCK } from "./hunt.mjs";

/** the --from path of replay, explain and verify-fix (one place to resolve it) */
export function fromPath(p) { return p; }

const log = (o) => (msg) => { if (!o.json && !o.quiet) process.stderr.write(msg + "\n"); };
const loadOracle = (f) => (f ? readFileSync(f, "utf8").split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.trim()) : null);
const target1 = (o) => !!(o.oracle || o.match);
const huntOpts = (o) => ({ at: o.at, clock: o.clock === undefined ? undefined : normClock(o.clock), "park-every": o["park-every"], "zero-free": o["zero-free"], pp: o.pp, ...(o.smp !== undefined ? { smp: o.smp } : {}), ...(o.sick !== undefined ? { sick: o.sick } : {}), chaos: o.chaos, jump: o.jump, step: o.step, jitter: o.jitter, mem: o.mem, kenv: o.kenv, tmo: o.tmo ? +o.tmo * 1000 : undefined, jobs: o.jobs, chunk: o.chunk, nice: o.nice ? +o.nice : 0, oracle: loadOracle(o.oracle), match: o.match });

/** target -> initrd path (builds Go packages / wraps binaries on the fly) */
// -race (go test -race / --race): the race detector inside the guest when an aarch64 C toolchain is found, else the
// pre-0.3.0 behaviour (a warning; the plain build). Returns the toolchain for build({ race }) or null.
export function raceFor(wanted, say, find = raceToolchain) {
  if (!wanted) return null;
  const tc = find();
  if (!tc) { say(`warning: ${RACE_IGNORED}`); return null; }
  say(`-race: Go race detector in the guest (CGO_ENABLED=1 CC=${tc.cc}, static external link)`);
  return tc;
}

// fixture files of a Go test package (lib/build.mjs listFixtures): on unless --no-fixtures; --fixtures-max MiB caps them
const fxOpts = (o) => ({ fixtures: o["no-fixtures"] ? false : undefined, fixturesMax: o["fixtures-max"] !== undefined ? +o["fixtures-max"] * 2 ** 20 : undefined });
// Python / Node.js commands after -- (lib/rt): opt-in by the command itself; null for everything else
const rtCmd = async (rest) => { const m = await import("./rt/cli.mjs"); return m.runtimeOf(rest) ? m : null; };
const isDirPath = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
let lastBuild = null; // what the last ensureInitrd built: a Go package's run.json records it, so a fix can be rebuilt the same way
function ensureInitrd(target, o, { test = true } = {}) {
  if (!target) throw new Error("missing <initrd|binary|go-package>");
  // an image path that does not exist is not a Go package: say so instead of a go toolchain error
  if (/\.(cpio\.gz|cpio|capsule)$/.test(target) && !existsSync(target)) throw new Error(`image not found: ${target}${/\.capsule$/.test(target) ? "" : " (a hunt directory has its image in run.json: --from <dir>; a capsule: exhumo capsule unpack <capsule>)"}`);
  const looksGo = !(existsSync(target) && statSync(target).isFile());
  let r;
  try { r = build(target, { test: o.main ? false : test, outDir: o["build-dir"], dir: o.dir, files: o.files, name: o.name, goFlags: o.tags ? ["-tags", o.tags] : [], race: looksGo ? raceFor(o.race, log(o)) : null, go: o.go, log: log(o), ...fxOpts(o) }); }
  catch (e) { if (e.notMain) e.message += " (drop --main: without it the package's tests are built)"; throw e; }
  if (r.kind === "notests") throw new Error(`${target} has no test files`);
  assertImageStarts(r.initrd); // an image whose /prog cannot run gives no verdict (exit 5), never NOT FIXED or a seed
  lastBuild = r.kind === "go" ? { pkg: r.pkg, arg: target, tags: o.tags || null, dir: o.dir ? resolve(o.dir) : null, test: !o.main && test, ...(r.race ? { race: true } : {}), ...(r.go?.source === "--go" ? { go: r.go.version } : {}), ...(r.fixtures ? { fixtures: r.fixtures } : {}), ...(o["no-fixtures"] ? { noFixtures: true } : {}) } : null;
  return r.initrd;
}

// ---------------------------------------------------------------- build
export async function cmdBuild({ pos, opt: o, rest }) {
  const rt = !pos[0] || isDirPath(pos[0]) ? await rtCmd(rest || []) : null;
  if (rt) { const { initrd, meta } = await rt.rtBuild(rest, { ...o, dir: pos[0] || o.dir }, log(o), { out: o.out || o["build-dir"] }); const sc = rt.rtSched(o, meta);
    return { code: 0, result: { ok: true, kind: "runtime", initrd, image: meta, next: `${CMD} hunt ${rel(initrd)} --seeds 1..20${sc.at ? ` --at ${sc.at}` : ""} --mem ${sc.mem}` }, text: initrd }; }
  let r;
  try { r = build(pos[0], { test: !!o.test, outDir: o.out || o["build-dir"], dir: o.dir, files: o.files, name: o.name, goFlags: o.tags ? ["-tags", o.tags] : [], race: raceFor(o.race, log(o)), go: o.go, log: log(o), ...fxOpts(o) }); }
  catch (e) {
    // forgot --test on a library package: say so with the command to run, before anything is written
    if (e.notMain) { const q1 = (s) => (/^[\w@%+=:,./-]+$/.test(String(s)) ? String(s) : `'${String(s).replace(/'/g, `'\\''`)}'`);
      const cmd = [`${CMD} build`, q1(pos[0]), "--test", o.out ? `-o ${q1(o.out)}` : o["build-dir"] ? `--build-dir ${q1(o["build-dir"])}` : null, o.tags ? `--tags ${q1(o.tags)}` : null, o.dir ? `--dir ${q1(o.dir)}` : null, o.race ? "--race" : null, o.go ? `--go ${q1(o.go)}` : null].filter(Boolean).join(" ");
      e.message = `${e.message}:\n  ${cmd}`; e.hint = cmd; }
    throw e;
  }
  if (r.kind === "notests") return { code: 1, result: { ok: false, error: `${pos[0]} has no test files` } };
  return { code: 0, result: { ok: true, ...r, next: `${CMD} hunt ${rel(r.initrd)} --seeds 1..20 -- ${o.test ? "-test.run '^TestName$' -test.timeout 120s" : "<args>"}` }, text: `${r.initrd}` };
}

// ---------------------------------------------------------------- hunt
export async function cmdHunt({ pos, opt: o, rest }) {
  huntOpts(o); // validate the schedule options before building anything
  const rt = !pos[0] || isDirPath(pos[0]) ? await rtCmd(rest) : null;
  if (rt) { const { initrd, meta } = await rt.rtBuild(rest, { ...o, dir: pos[0] || o.dir }, log(o), { out: o["build-dir"] }); Object.assign(o, rt.rtSched(o, meta)); pos[0] = initrd; rest = []; }
  const initrd = ensureInitrd(pos[0], o);
  const seeds = o.seeds || "1..20";
  const say = log(o);
  const p = engineParams(huntOpts(o));
  say(`hunt ${basename(initrd)}: seeds ${seeds}, ${p.mode} mode${p.at ? ` (fork at ${p.at})` : ""}, clock ${p.clock}, chaos ${p.chaos} jump ${p.jump}, args: ${rest.join(" ")}`);
  let warned = false; let recs = [];
  let firstShown = false;
  const hunt1 = (extra = {}) => runSeeds({
    ...huntOpts(o), ...extra, initrd, args: rest, seeds, seedsSpec: seeds, outDir: extra.outDir ?? o.out, stopOnFirst: !!o.first, save: o["all-output"] ? "all" : "fail", target: lastBuild,
    onRecord: (r, params) => {
      recs.push(r);
      if (!warned && !o.json) { const w = forkCollapseWarning(recs, params); if (w) { warned = true; process.stderr.write(`exhumo: warning: ${w}\n`); } }
      if (o.json || o.quiet) return;
      process.stderr.write(`seed ${r.seed}: ${r.status.padEnd(4)}${r.match && (o.oracle || o.match) ? " MATCH" : ""} ${r.secs.toFixed(1)} s, hash ${r.hash}${r.tests?.length ? ` | ${r.tests.join(",")}` : r.sig ? ` | ${r.sig}` : ""}\n`);
      if (r.match && !firstShown) { firstShown = true; process.stderr.write(`  -> first match, replay: ${replayCommand(rel(initrd), r.seed, params, rest, r.hash)}\n`); }
    },
  });
  // the default schedule rotation (lib/rotate.mjs): no schedule option given -> default first, then the others
  const R = await import("./rotate.mjs");
  const rot = rt ? null : R.rotationOf(o);
  let s, rotation = null;
  if (!rot) s = await hunt1();
  else {
    const target = !!(o.oracle || o.match);
    const baseDir = resolve(o.out || `.exhumo/runs/${new Date().toISOString().replace(/[:.]/g, "-")}`);
    let mem = o.mem;
    const r = await R.rotate({ rot, target, say, isGo: true,
      found: (x) => (target ? x.matched > 0 : x.fail > 0),
      readRecs: (x) => readResults(x.results),
      run: async (pass, { makeStopIf }) => {
        recs = []; warned = false;
        if (pass.id !== rot.passes[0]) say(`hunt ${basename(initrd)}: seeds ${seeds} under ${pass.flags}`);
        // the next 1-vCPU schedules run with the memory the first one settled on; --smp passes size their own (more
        // vCPUs need more guest memory), unless --mem was given
        const x = await hunt1({ ...pass.opts, ...(o.mem !== undefined ? { mem: o.mem } : (pass.smp ? { memFloor: Math.max(mem ?? 0, R.SMP_MEM_FLOOR) } : mem !== undefined ? { mem } : {})), makeStopIf, outDir: pass.id === rot.passes[0] ? baseDir : `${baseDir}-${pass.id}` });
        if (mem === undefined && !pass.smp) mem = x.params.mem;
        return x;
      } });
    s = r.s; rotation = r.passes; s.rotation = rotation;
  }
  // a hunt that lost seeds (engine process killed) and found nothing has not shown that nothing fails: exit 3, not 0
  const code = s.errors.length && !s.runs ? 3 : s.matched ? 1 : !s.complete ? 3 : 0;
  // the result first: the first matching seed, its hash, its first failure line and where, its console file
  let fm = [], body = "";
  if (s.firstMatch) {
    let raw = null; try { raw = s.firstMatch.output ? readFileSync(s.firstMatch.output, "utf8") : null; } catch {}
    const failure = raw !== null ? firstFailure(raw) : null; s.firstMatch.failure = failure;
    if (raw !== null && o.console) body = consoleSection(raw, { all: true, file: rel(s.firstMatch.output) }).body;
    fm = [`exhumo hunt: FOUND seed ${s.firstMatch.seed} ${s.firstMatch.status}${exitText(s.firstMatch.exit ?? null) && s.firstMatch.status !== "ok" ? ` (${exitText(s.firstMatch.exit)})` : ""}, hash ${s.firstMatch.hash} (${s.fail}/${s.runs} seeds failed${s.oracle ? `, ${s.matched} matched the oracle` : ""})`,
      ...failureLines(failure), ...(s.firstMatch.output ? [`  console: ${rel(s.firstMatch.output)}${o.console ? " (below, engine lines hidden)" : " (--console prints it)"}`] : []),
      `  replay: ${s.firstMatch.replay}`, ""];
  } else fm = [`exhumo hunt: no matching seed (${s.runs}/${s.total} seeds run${s.complete ? "" : ", INCOMPLETE"})`, ""];
  const text = [
    ...fm,
    `${s.complete ? "" : "INCOMPLETE: "}${s.runs}/${s.total} seeds run, ${s.fail} failed${s.oracle ? `, ${s.matched} matched the oracle` : ""} (${(100 * s.failRate).toFixed(0)}%), ${s.cpuSeconds} cpu-s, ${s.wallSeconds} s wall`,
    ...(s.firstMatch ? [] : neverFailedHints(CMD, { seeds })),
    `results: ${s.results}`,
    ...(rotation ? [`schedules: ${rotation.map((x) => `${x.flags} ${x.starved ? `stopped after ${x.runs} seeds (cannot progress on 1 vCPU)` : `${x.found ? "FOUND " : ""}${target1(o) ? x.matched : x.fail}/${x.runs}`}`).join(", ")}`] : []),
    ...s.warnings.map((w) => `warning: ${w}`),
    ...s.errors.map((e) => `engine error: ${e.split("\n")[0]}`),
  ].join("\n") + body;
  return { code, result: s, text };
}

// ---------------------------------------------------------------- replay
export async function cmdReplay({ pos, opt: o, rest }) {
  if (o.seed === undefined) throw new Error("replay needs --seed S");
  let args = rest, ho = huntOpts(o), outDir = o.out;
  if (o.from) o.from = fromPath(o.from);
  // --from <hunt dir>: inherit parameters/args (and the snapshot) from a previous hunt
  if (o.from) {
    const m = JSON.parse(readFileSync(join(o.from, "run.json"), "utf8"));
    if (!rest.length) args = m.args;
    ho = { ...ho, ...Object.fromEntries(Object.entries(m.params).filter(([k]) => o[k] === undefined)) };
    if (!pos[0]) pos[0] = m.initrd;
  }
  const initrd = ensureInitrd(pos[0], o);
  outDir ||= join(o.from || ".exhumo", `replay-${o.seed}-${Date.now()}`);
  if (o.from && ho.at && existsSync(join(o.from, "snap"))) { mkdirSync(outDir, { recursive: true }); /* reuse the hunt's snapshot bytes */ for (const f of ["snap", "snap.json"]) writeFileSync(join(outDir, f), readFileSync(join(o.from, f))); }
  const reps = +(o.reps || 1);
  const s = await runSeeds({ ...ho, autoMem: false, jobs: 1, initrd, args, seeds: [+o.seed], reps, outDir, save: "all", resultsName: "replay.jsonl" });
  const rs = readResults(join(outDir, "replay.jsonl"));
  const r = rs[0]; if (!r) throw new Error(`replay produced no result: ${s.errors.join("\n")}`);
  if (!s.complete || rs.length < reps) throw new Error(`replay incomplete: ${rs.length}/${reps} repetitions have a result (engine process killed: out of memory?): ${s.errors.join("\n")}`);
  const repHashes = rs.map((x) => x.hash); const stable = repHashes.every((h) => h === r.hash);
  const output = readFileSync(r.output, "utf8");
  let expect = o.expect || null;
  const failure = r.status === "ok" ? null : firstFailure(output);
  const res = { seed: +o.seed, status: r.status, match: r.match, hash: r.hash, expected: expect, hashMatches: expect ? expect === r.hash : null, reps: rs.length, repsIdentical: stable, tests: r.tests, sig: r.sig, exit: r.exit, output: o.json ? output : undefined, outputFile: r.output, clock: s.params.clock, params: s.params, args, goVersion: goVersionOfImage(initrd, extractFromInitrd), failure };
  const code = (expect && expect !== r.hash) || !stable ? 2 : r.status === "ok" ? 0 : 1;
  // the result first (verdict, seed, hash, the first failure and where), then the guest console (lib/console.mjs:
  // display only, the hash is the engine's, of the raw console in outputFile)
  const head = `exhumo replay: seed ${o.seed} ${r.status}${exitText(r.exit) && r.status !== "ok" ? ` (${exitText(r.exit)})` : ""}, hash ${r.hash}${s.params.clock !== DEFAULT_CLOCK ? ` (clock ${s.params.clock})` : ""}${expect ? (expect === r.hash ? " (matches expected)" : ` (EXPECTED ${expect}: NOT deterministic or different parameters/build)`) : ""}${rs.length > 1 ? (stable ? `, identical in ${rs.length}/${rs.length} repetitions` : `, NON-DETERMINISTIC across repetitions: ${repHashes.join(" ")}`) : ""}`;
  const con = consoleSection(output, { all: !!o.console, fail: r.status !== "ok", file: rel(r.output) });
  const text = [head, ...failureLines(failure), con.head].join("\n") + con.body;
  return { code, result: res, text, textToStdout: true, block: { head, failure, console: con } };
}

// ---------------------------------------------------------------- explain
export async function cmdExplain({ pos, opt: o, rest }) {
  if (o.seed === undefined) throw new Error("explain needs --seed S (a failing seed of a hunt)");
  // runtime images (Python, Node.js; lib/rt/explain.mjs): evidence from the runs and the program's stack traces
  { const fd = o.from ? fromPath(o.from) : null; const run = fd && existsSync(join(fd, "run.json")) ? JSON.parse(readFileSync(join(fd, "run.json"), "utf8")) : null;
    const rtm = await import("./rt/image.mjs");
    if ((run && rtm.runtimeMeta(run.initrd)) || (!fd && pos[0] && rtm.runtimeMeta(pos[0]))) {
      if (!run) throw new Error("explain of a Python/Node.js image needs --from <hunt or flaky dir> (the hunt's schedule parameters and passing seeds)");
      const { rtExplain } = await import("./rt/explain.mjs");
      const r = await rtExplain({ from: fd, seed: +o.seed, o, log: log(o) });
      if (!r.ok) return { code: 2, result: r, text: `seed ${o.seed} does not fail (${r.status}, hash ${r.hash}): nothing to explain` };
      return { code: 0, result: r, text: r.text };
    } }
  let args = rest, ho = huntOpts(o), target = pos[0];
  if (o.from) o.from = fromPath(o.from);
  if (o.from) {
    const m = JSON.parse(readFileSync(join(o.from, "run.json"), "utf8"));
    if (!rest.length) args = m.args;
    ho = { ...ho, ...Object.fromEntries(Object.entries(m.params).filter(([k]) => o[k] === undefined)) };
    target ||= m.initrd;
  }
  const p = engineParams(ho);
  if (p.pp) throw new Error("explain does not support --pp (precision preemption) seeds yet: replay the seed, or hunt the same test without --pp and explain one of those seeds");
  if (p.smp) throw new Error("explain does not support --smp seeds yet: replay the seed (exhumo replay ... --smp N --seed S)");
  if (p.sick) throw new Error("explain does not support --sick seeds yet: replay the seed (exhumo replay ... --sick gentle --seed S)");
  if (p.mode === "fork") throw new Error("explain works on boot-mode seeds only: hunt again without --at, then explain that seed");
  if (p.clock !== DEFAULT_CLOCK && p.clock !== PARK_CLOCK) throw new Error(`explain works on ${DEFAULT_CLOCK} and ${PARK_CLOCK} seeds only (this seed uses --clock ${p.clock}): hunt again with one of them, then explain that seed`);
  const initrd = ensureInitrd(target, o);
  const out = resolve(o.out || join(".exhumo", `explain-${o.seed}-${Date.now()}`));
  mkdirSync(out, { recursive: true });
  // symbols: --bin, else the binary next to a exhumo-built initrd, else /prog extracted from the initrd
  let bin = o.bin ? resolve(o.bin) : null;
  if (!bin) { const sib = initrd.replace(/\.cpio\.gz$/, ""); if (sib !== initrd && existsSync(sib) && elfInfo(sib).elf) bin = sib; }
  if (!bin) { const prog = extractFromInitrd(initrd, "prog"); if (prog) { bin = join(out, "prog"); writeFileSync(bin, prog); } }
  // --json (the mode jobs run in): stdout is the result document, so progress goes to stderr (the job's log.txt) as
  // one line per step, and to <out>/progress.json (read by job_status as its structured `progress` field)
  const say = o.json ? (s) => { if (!o.quiet) process.stderr.write(s + "\n"); } : log(o);
  const progFile = join(out, "progress.json");
  const onProgress = (pr) => {
    try { writeFileSync(progFile + ".tmp", JSON.stringify(pr)); renameSync(progFile + ".tmp", progFile); } catch {}
    if (o.json && !o.quiet) process.stderr.write(`progress: phase=${pr.phase} runs=${pr.runs}/${pr.budget} essential_jumps=${pr.essential_jumps ?? "-"}${pr.fixed_jumps ? ` (+${pr.fixed_jumps} fixed)` : ""}${pr.studied_total ? ` studied=${pr.studied}/${pr.studied_total}` : ""}\n`);
  };
  const { explain } = await import("./explain.mjs");
  const r = await explain({ initrd, seed: +o.seed, args, bin, out, params: p, sig: o.sig, exact: !!o.exact, window: o.window, end: o.end, patience: o.patience, budget: o.budget, maxEssential: o["max-essential"], anchored: !!o.anchored,
    jobs: o.jobs, subsets: !!o.subsets, early: o["no-early"] ? false : undefined, snapshots: o["no-snapshots"] ? false : undefined, keepSnapshots: !!o["keep-snapshots"],
    log: (s) => say(s), progress: (s) => { if (!o.json && !o.quiet) process.stderr.write(s); }, onProgress });
  if (!r.ok) return { code: 2, result: r, text: `seed ${o.seed} does not fail (${r.status}, hash ${r.hash}): nothing to explain` };
  // where this report comes from (read by `exhumo ui` and the editor extension to link it to its hunt)
  try { writeFileSync(join(out, "source.json"), JSON.stringify({ tool: "exhumo", kind: "explain", created: new Date().toISOString(), from: o.from ? resolve(o.from) : null, initrd: resolve(initrd), bin, seed: +o.seed, hash: r.hash, args, params: p }, null, 1)); } catch {}
  const { text, ...rest2 } = r;
  return { code: 0, result: o.json ? { ...rest2, text } : rest2, text };
}

// ---------------------------------------------------------------- verify-fix
export async function cmdVerifyFix({ pos, opt: o, rest }) {
  const [buggyT, fixedT] = pos; huntOpts(o);
  if (!buggyT || !fixedT) throw new Error("verify-fix <buggy> <fixed> [--seeds 1..20 | --failing 3,7] [--others K] -- args");
  const say = log(o); const ho = huntOpts(o);
  if (o.from) o.from = fromPath(o.from);
  const base = resolve(o.out || `.exhumo/verify-${Date.now()}`);
  const rt = await rtCmd(rest);
  let buggy, fixed;
  if (rt && (isDirPath(buggyT) || isDirPath(fixedT))) {
    // runtime images: a project directory is built with the same command (into its own .exhumo/build)
    const img = async (t, tag) => (isDirPath(t) ? (await rt.rtBuild(rest, { ...o, dir: t }, say, { out: join(base, `build-${tag}`) })) : { initrd: resolve(t), meta: rt.runtimeMeta(t) });
    const b = await img(buggyT, "buggy"), f = await img(fixedT, "fixed");
    const sc = rt.rtSched(o, b.meta || f.meta || { mem: 256 });
    if (o.at === undefined && sc.at) { o.at = sc.at; ho.at = sc.at; }
    if (o.mem === undefined && !o.from) { const mem = Math.max(b.meta?.mem || 0, f.meta?.mem || 0) || undefined; if (mem) { o.mem = mem; ho.mem = mem; } }
    buggy = b.initrd; fixed = f.initrd; rest = [];
  } else { buggy = ensureInitrd(buggyT, o); fixed = ensureInitrd(fixedT, o); }
  let failing, buggyStats, fromClock = null;
  if (o.failing) { failing = parseSeeds(o.failing); buggyStats = { given: true }; }
  else if (o.from) { const rs = readResults(o.from);
    // a hunt of an image that never started (made before 0.5.0-rc.3 refused such images): its "failures" are execve errors
    { const r0 = rs.filter((r) => !r.rep), why = r0.length ? startFailure(r0[0]) : null; if (why && r0.every((r) => startFailure(r))) throw new ImageStartError(`${basename(buggy)} (the hunt in ${rel(resolve(o.from))}): ${why}`); }
    // the hunt's clock is recorded with every result: the fixed build runs under the same clock unless --clock is given
    fromClock = rs[0]?.clock ?? DEFAULT_CLOCK; if (o.clock === undefined) ho.clock = fromClock;
    // guest memory is part of a seed's identity: the fixed build runs with the hunt's memory unless --mem is given
    if (o.mem === undefined && rs[0]?.mem !== undefined) ho.mem = rs[0].mem;
    if (o.pp === undefined && rs[0]?.ppParams) ho.pp = rs[0].ppParams;
    if (o.sick === undefined && rs[0]?.sickParams) ho.sick = rs[0].sickParams;
    if (o.smp === undefined && rs[0]?.smpParams) ho.smp = rs[0].smpParams; failing = rs.filter((r) => r.match && !r.rep).map((r) => r.seed); const r0 = rs.filter((r) => !r.rep); buggyStats = { from: o.from, runs: r0.length, matched: failing.length, failRate: r0.length ? +(failing.length / r0.length).toFixed(3) : null }; }
  else {
    say(`[1/2] buggy build: seeds ${o.seeds || "1..20"}`);
    const s = await runSeeds({ ...ho, initrd: buggy, args: rest, seeds: o.seeds || "1..20", outDir: join(base, "buggy") });
    failing = s.matchSeeds; buggyStats = { runs: s.runs, matched: s.matched, failRate: s.failRate, results: s.results };
    if (ho.mem === undefined) ho.mem = s.params.mem; // the fixed build runs with the memory the buggy hunt chose
  }
  // a buggy rate too low for this check to say more than "weak evidence": probe a few other schedules on the buggy
  // build first (lib/cert-probe.mjs). A much higher rate under one of them makes it the schedule of this check: the
  // buggy build runs its seeds again under it (fresh runs: the probe's seeds never count), then the fixed build.
  let probe = null, probedSeeds = null;
  { const { runsForLuck } = await import("./agent.mjs");
    const P0 = await import("./cert-probe.mjs");
    const K0 = +(o.others ?? 20), rate0 = buggyStats.failRate ?? null, need0 = rate0 ? runsForLuck(rate0) : null;
    const weak = !o.failing && (!failing.length || need0 == null || need0 > failing.length + K0);
    const rs0 = o.from ? readResults(o.from)[0] : null;
    const inherited = !!(rs0 && (rs0.smpParams || rs0.ppParams || rs0.sickParams || (fromClock && canonClock(fromClock) !== DEFAULT_CLOCK) || (rs0.params?.mode === "fork")));
    if (weak && !rt && P0.probeOn(o) && !P0.userChoseSchedule(o) && !inherited) {
      const why = failing.length ? `the buggy build fails ${failing.length}/${buggyStats.runs} runs: ${failing.length + K0} fixed runs give P(luck) above 0.001 (>= ${need0} runs needed)` : `the buggy build did not fail on any seed`;
      say(`[probe] ${why}: trying other schedules on the buggy build first (${P0.PROBE_SEEDS} seeds each; --probe off to skip)`);
      const pr = await P0.probeSchedules({ initrd: buggy, args: rest, ho, base: { k: failing.length, n: buggyStats.runs || 0 }, outDir: join(base, "probe"), say });
      if (pr.chosen) {
        for (const k of P0.SCHED_KEYS.concat(["zero-free"])) delete ho[k];
        Object.assign(ho, pr.chosen.opts);
        const sd = o.seeds || "1..20"; probedSeeds = parseSeeds(sd);
        say(`[probe] using ${pr.chosen.flags} (${pr.chosen.failing}/${pr.chosen.runs} probe seeds fail): [1/2] buggy build again on seeds ${sd} under it`);
        const s = await runSeeds({ ...ho, initrd: buggy, args: rest, seeds: sd, outDir: join(base, "buggy-probed") });
        const before = failing.length;
        failing = s.matchSeeds; buggyStats = { runs: s.runs, matched: s.matched, failRate: s.failRate, results: s.results, schedule: pr.chosen.flags };
        if (ho.mem === undefined) ho.mem = s.params.mem;
        probe = P0.probeRecord(pr, why, { schedule: pr.chosen.flags, failing: failing.length, runs: s.runs, defaultFailing: before });
      } else { probe = P0.probeRecord(pr, why, null); say(`[probe] no schedule raised the buggy failure rate much (${P0.probeLine(pr)}): keeping the hunt's schedule`); }
    } }
  if (!failing.length) return { code: 2, result: { verdict: "inconclusive", reason: "no failing seed on the buggy build: nothing to verify (widen --seeds or change --chaos/--at)", buggy: buggyStats, ...(probe ? { probe } : {}) }, text: `INCONCLUSIVE: the buggy build did not fail on any seed; nothing to verify${probe ? `\nschedules probed: ${probe.tried.map((t) => `${t.flags}: ${t.error ? "not run" : `${t.failing}/${t.runs}`}`).join(", ")}` : ""}` };
  const K = +(o.others ?? 20);
  const hunted = probedSeeds || (o.seeds ? parseSeeds(o.seeds) : failing); const top = Math.max(...hunted, ...failing);
  const others = Array.from({ length: K }, (_, i) => top + 1 + i);
  const seeds = [...failing, ...others];
  say(`[2/2] fixed build: ${failing.length} failing seeds (${failing.slice(0, 12).join(",")}${failing.length > 12 ? ",..." : ""}) + ${K} others (${others[0] ?? "-"}..${others.at(-1) ?? "-"})`);
  const f = await runSeeds({ ...ho, initrd: fixed, args: rest, seeds, outDir: join(base, "fixed") });
  const rs = readResults(f.results).filter((r) => !r.rep);
  const stillFail = rs.filter((r) => (r.match || r.status !== "ok")).map((r) => r.seed);
  const p = buggyStats.failRate ?? null; const n = rs.length;
  // planned vs completed: a fix is never declared from fewer runs than planned (engine processes killed, e.g. OOM)
  const planned = seeds.length, lostRuns = seeds.filter((sd) => !rs.some((r) => r.seed === sd));
  if (!stillFail.length && (lostRuns.length || !f.complete)) {
    const reason = `only ${n}/${planned} planned runs completed on the fixed build (${lostRuns.length} lost: engine process killed, out of memory?): a fix cannot be verified from missing runs`;
    const res = { verdict: "inconclusive", incomplete: true, reason, planned, completed: n, lost: lostRuns, errors: f.errors, clock: f.params.clock, params: f.params,
      buggy: { ...buggyStats, failingSeeds: failing }, fixed: { runs: n, planned, failing: [], lost: lostRuns, results: f.results } };
    try { mkdirSync(base, { recursive: true }); writeFileSync(join(base, "verify.json"), JSON.stringify({ tool: "exhumo", kind: "verify-fix", created: new Date().toISOString(), buggyInitrd: buggy, fixedInitrd: fixed, args: rest, others: K, from: o.from ? resolve(o.from) : null, ...res }, null, 1)); } catch {}
    return { code: 2, result: res, text: `INCONCLUSIVE: ${reason}. Retry with fewer parallel jobs (-j 1) or a smaller --mem.${f.errors?.length ? `\nengine error: ${f.errors[0].split("\n")[0]}` : ""}` };
  }
  // never an exact 0: a buggy build that failed every run is counted as failing runs/(runs+1) of them (one more
  // run could have passed), and the value keeps 3 significant digits however small (8.1e-22, not 0)
  const pEff = p === 1 ? (buggyStats.runs ? buggyStats.runs / (buggyStats.runs + 1) : null) : p;
  const pChance = pEff != null && pEff < 1 ? Number(Math.pow(1 - pEff, n).toPrecision(3)) : null;
  const res = {
    verdict: stillFail.length ? "not-fixed" : "fixed", planned, completed: n, buggyInitrd: buggy, fixedInitrd: fixed, ...(lostRuns.length ? { lost: lostRuns } : {}), clock: f.params.clock, params: f.params, buggy: { ...buggyStats, failingSeeds: failing, goVersion: goVersionOfImage(buggy, extractFromInitrd) }, fixed: { goVersion: goVersionOfImage(fixed, extractFromInitrd), runs: n, failing: stillFail, results: f.results, failingDetail: rs.filter((r) => stillFail.includes(r.seed)).slice(0, 5).map((r) => ({ seed: r.seed, status: r.status, tests: r.tests, sig: r.sig, replay: replayCommand(fixed, r.seed, f.params, rest) })) },
    // chance that the fixed build passes n runs while still having the bug at the buggy failure rate
    pAllPassByChance: pChance,
    note: "A seed is a schedule of ONE binary image; on the fixed build the same seed is a different schedule, so this check is statistical: it runs the buggy-failing seeds plus K fresh ones.",
    ...(probe ? { probe } : {}),
  };
  // the fix check as a file next to its runs: what `exhumo ui` and the editor extension show as the proof of the fix
  try { mkdirSync(base, { recursive: true }); writeFileSync(join(base, "verify.json"), JSON.stringify({ tool: "exhumo", kind: "verify-fix", created: new Date().toISOString(), buggyInitrd: buggy, fixedInitrd: fixed, args: rest, others: K, from: o.from ? resolve(o.from) : null, ...res, warning: fromClock && canonClock(fromClock) !== f.params.clock && !probe?.chosen ? `the buggy hunt used --clock ${fromClock} but the fixed build ran with --clock ${f.params.clock}` : undefined }, null, 1)); } catch {}
  if (fromClock && canonClock(fromClock) !== f.params.clock && !probe?.chosen) res.warning = `the buggy hunt used --clock ${fromClock} but the fixed build ran with --clock ${f.params.clock}`;
  // text mode says what the agent format says (lib/agent.mjs verifySummary): same verdict levels, same words
  const { verifySummary } = await import("./agent.mjs");
  const vs = verifySummary(res, { pos, opt: o, rest });
  const probeText = probe ? (probe.chosen ? `schedule: ${probe.chosen} (chosen by a probe: under the hunt's schedule the buggy build failed ${probe.after.defaultFailing}/${probe.baseline.runs}; probed ${probe.tried.map((t) => `${t.flags}: ${t.error ? "not run" : `${t.failing}/${t.runs}`}`).join(", ")} on seeds ${probe.seeds}, which P(luck) does not use)\n`
    : `schedules probed on the buggy build (seeds ${probe.seeds}): ${probe.tried.map((t) => `${t.flags}: ${t.error ? "not run" : `${t.failing}/${t.runs}`}`).join(", ")}; none raised the failure rate enough\n`) : "";
  const certNext = vs.next && / certify /.test(vs.next) && !stillFail.length;
  const text = `${res.warning ? `warning: ${res.warning}\n` : ""}${vs.verdict}\n${probeText}  ${vs.confidence}${vs.next && vs.next !== "none" ? `\nnext: ${vs.next}${certNext ? "   # a fix certificate for the PR, that anyone can re-check" : ""}` : ""}`;
  return { code: stillFail.length ? 1 : 0, result: res, text };
}

// ---------------------------------------------------------------- flaky
const GO_TEST_VALUE_FLAGS = { run: "-test.run", skip: "-test.skip", timeout: "-test.timeout", count: "-test.count", cpu: "-test.cpu", parallel: "-test.parallel", bench: "-test.bench", benchtime: "-test.benchtime", tags: null };
const GO_TEST_BOOL_FLAGS = { v: "-test.v", short: "-test.short", failfast: "-test.failfast" };
export function parseGoTest(rest) {
  let a = [...rest]; if (a[0] === "go") a.shift(); if (a[0] === "test") a.shift();
  const pkgs = [], testArgs = [], warnings = []; let tags = null, race = false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    if (!x.startsWith("-")) { pkgs.push(x); continue; }
    let [k, v] = x.replace(/^--?/, "").split(/=(.*)/s);
    if (k.startsWith("test.")) { testArgs.push(`-${k}`, ...(v !== undefined ? [v] : [])); continue; }
    if (k in GO_TEST_BOOL_FLAGS) { testArgs.push(GO_TEST_BOOL_FLAGS[k]); continue; }
    if (k in GO_TEST_VALUE_FLAGS) { if (v === undefined) v = a[++i]; if (k === "tags") tags = v; else testArgs.push(GO_TEST_VALUE_FLAGS[k], v); continue; }
    if (k === "race") { race = true; continue; } // built with the race detector if a toolchain is found (raceFor)
    warnings.push(`ignored go test flag ${x}`);
  }
  if (!testArgs.includes("-test.timeout")) testArgs.push("-test.timeout", "120s");
  return { pkgs: pkgs.length ? pkgs : ["."], testArgs, tags, race, warnings };
}

// the first assertion line of a failing test in a guest output file ("registry_test.go:21: round 3: dialed 2 times")
function firstAssert(file, test) {
  if (!file || !existsSync(file)) return null;
  const L = readFileSync(file, "utf8").split(/\r?\n/);
  const i = Math.max(0, L.findIndex((l) => l.includes(`--- FAIL: ${test}`)));
  const m = L.slice(i).find((l) => /\S+_test\.go:\d+:/.test(l)) || L.slice(i).find((l) => /^panic: /.test(l));
  return m ? m.trim().slice(0, 120) : null;
}

export async function cmdFlaky({ opt: o, rest }) {
  const say = log(o); huntOpts(o);
  const rt = await rtCmd(rest);
  if (rt) {
    const { encodeCommentData, flakyCommentData } = await import("./comment-data.mjs");
    const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
    return rt.rtFlaky({ o, rest, ho: huntOpts(o), say, runSeeds, readResults, replayCommand, engineParams, version, encode: (rep, v) => encodeCommentData(flakyCommentData(rep, { version: v })) });
  }
  const g = parseGoTest(rest); g.warnings.forEach((w) => say(`warning: ${w}`));
  const R = await import("./rotate.mjs"); const rot = R.rotationOf(o);
  const race = raceFor(g.race || o.race, say);
  const dir = resolve(o.dir || ".");
  const base = resolve(o.out || ".exhumo/flaky");
  const goSel = selectGo(o.go, dir, { log: say }); // one toolchain for every package of the run
  const pkgs = goTestPackages(g.pkgs, dir, goSel);
  say(`flaky: ${pkgs.length} package(s) with tests, seeds ${o.seeds || "1..20"}, test args: ${g.testArgs.join(" ")}`);
  const report = { seeds: o.seeds || "1..20", clock: engineParams(huntOpts(o)).clock, testArgs: g.testArgs, tags: g.tags || o.tags || null, ...(race ? { race: true } : {}), packages: [], flaky: [], broken: [] };
  for (const pkg of pkgs) {
    const name = pkg.replace(/[^\w.-]+/g, "_");
    let r;
    try { r = build(pkg, { test: true, dir, outDir: join(base, "build"), name: `${name}.test`, goFlags: (g.tags || o.tags) ? ["-tags", g.tags || o.tags] : [], race, go: goSel, log: say, ...fxOpts(o) }); }
    catch (e) { report.packages.push({ pkg, error: e.message.split("\n").slice(0, 6).join("\n") }); continue; }
    if (r.kind === "notests") continue;
    say(`hunting ${pkg}`);
    const flaky1 = (extra = {}) => runSeeds({ ...huntOpts(o), ...extra, initrd: r.initrd, args: g.testArgs, seeds: o.seeds || "1..20", outDir: extra.outDir ?? join(base, name), label: pkg, target: { pkg, arg: pkg, tags: g.tags || o.tags || null, dir, test: true, ...(r.fixtures ? { fixtures: r.fixtures } : {}), ...(o["no-fixtures"] ? { noFixtures: true } : {}) },
      onRecord: (x) => { if (!o.json && !o.quiet) process.stderr.write(`  seed ${x.seed}: ${x.status}${x.tests?.length ? ` ${x.tests.join(",")}` : ""}\n`); } });
    // the default schedule rotation (lib/rotate.mjs): default first; the next schedules only if no test failed
    let s, rotation = null, passOpts = {};
    if (!rot) s = await flaky1();
    else {
      let mem = o.mem;
      const rr = await R.rotate({ rot, target: false, say, isGo: true, found: (x) => x.fail > 0, readRecs: (x) => readResults(x.results),
        run: async (pass, { makeStopIf }) => {
          if (pass.id !== rot.passes[0]) say(`hunting ${pkg} under ${pass.flags}`);
          const x = await flaky1({ ...pass.opts, ...(o.mem !== undefined ? { mem: o.mem } : (pass.smp ? { memFloor: Math.max(mem ?? 0, R.SMP_MEM_FLOOR) } : mem !== undefined ? { mem } : {})), makeStopIf, outDir: pass.id === rot.passes[0] ? join(base, name) : join(base, `${name}--${pass.id}`) });
          if (mem === undefined && !pass.smp) mem = x.params.mem;
          x.passOpts = pass.opts; return x;
        } });
      s = rr.s; rotation = rr.passes; passOpts = s.passOpts || {};
    }
    let tests = Object.entries(s.byTest).map(([test, seeds]) => ({ ...(() => { const h = readResults(s.results).find((x) => x.seed === seeds[0])?.hash; return { replay: replayCommand(rel(r.initrd), seeds[0], s.params, g.testArgs, h) }; })(),
      pkg, test, failSeeds: seeds, runs: s.runs, rate: +(seeds.length / s.runs).toFixed(3), kind: "flaky",
      // replay with the EXACT hunt args: narrowing -test.run changes the program, hence the schedule of a seed
      hash: readResults(s.results).find((x) => x.seed === seeds[0])?.hash, initrd: r.initrd, results: s.results, huntDir: s.dir,
      assert: firstAssert(readResults(s.results).find((x) => x.seed === seeds[0])?.output, test),
      sig: Object.entries(s.bySignature || {}).find(([, v]) => v.includes(seeds[0]))?.[0],
    }));
    // A test that failed on EVERY seed is either broken or a race the chaos setting triggers almost always:
    // one baseline run without preemption pressure (chaos 0) tells them apart.
    if (tests.some((t) => t.failSeeds.length === s.runs)) {
      const b = await runSeeds({ ...huntOpts(o), ...passOpts, mem: s.params.mem, chaos: 0, initrd: r.initrd, args: g.testArgs, seeds: "1", outDir: join(base, name, "baseline-chaos0") });
      const bad = new Set(Object.keys(b.byTest));
      tests = tests.map((t) => t.failSeeds.length < s.runs ? t : { ...t, kind: bad.has(t.test) ? "always-fails" : "flaky", baselineChaos0: bad.has(t.test) ? "fails" : "passes" });
    }
    report.packages.push({ pkg, initrd: r.initrd, goVersion: r.go?.version ?? null, mem: s.params.mem, ...(rotation ? { rotation, schedule: rotation.find((x) => x.found)?.flags ?? null } : {}), ...(s.memAuto ? { memAuto: s.memAuto } : {}), ...(r.fixtures ? { fixtures: r.fixtures } : {}), runs: s.runs, planned: s.planned, fail: s.fail, results: s.results, tests, ...(s.complete ? {} : { incomplete: true, lost: s.lost, errors: s.errors }) });
    if (!s.complete) say(`warning: ${pkg}: ${s.lost.length} of ${s.planned} seeds have no result (engine process killed: out of memory?)`);
    for (const t of tests) (t.kind === "flaky" ? report.flaky : report.broken).push(t);
  }
  mkdirSync(base, { recursive: true });
  writeFileSync(join(base, "flaky.json"), JSON.stringify(report, null, 1));
  // summary.md is what CI posts as a PR comment: it also carries the hidden machine-readable block (lib/comment-data.mjs)
  const { encodeCommentData, flakyCommentData } = await import("./comment-data.mjs");
  const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  writeFileSync(join(base, "summary.md"), markdown(report) + (report.flaky.length || report.broken.length ? `\n${encodeCommentData(flakyCommentData(report, { version }))}\n` : ""));
  report.summaryMarkdown = join(base, "summary.md");
  const text = markdown(report);
  // nothing failed but some runs were lost: not a clean "no flaky test" (exit 3)
  report.incomplete = report.packages.some((p) => p.incomplete);
  return { code: report.flaky.length || report.broken.length ? 1 : report.incomplete ? 3 : 0, result: report, text };
}


export function markdown(rep) {
  const L = [`## exhumo flaky-test report`, ``, `Seeds \`${rep.seeds}\`, test args \`${rep.testArgs.join(" ")}\`${rep.clock && rep.clock !== DEFAULT_CLOCK ? `, clock \`${rep.clock}\`` : ""}.`, ``];
  const rows = [...rep.flaky, ...rep.broken];
  for (const p of rep.packages.filter((x) => x.incomplete)) L.push(`**Incomplete:** \`${p.pkg}\`: ${p.lost.length} of ${p.planned} seeds have no result (engine process killed, out of memory?). Re-run with fewer jobs (\`-j 1\`).`, ``);
  if (!rows.length) {
    L.push(`No failing test in ${rep.packages.reduce((s, p) => s + (p.runs || 0), 0)} runs across ${rep.packages.length} package(s).`);
    if (rep.packages.some((p) => p.runs)) L.push(``, ...neverFailedHints(CMD, { seeds: rep.seeds }));
  }
  else {
    // the proof ladder of the result card (lib/integrations/out/card.mjs), as on Slack, the dashboard and the share viewer
    L.push(`**Reproduced** · ● Found  ● Reproduced  ○ Explained  ○ Fixed with proof`, ``);
    L.push(`| package | test | kind | failing seeds | rate | first failure |`, `|---|---|---|---|---|---|`);
    const kindOf = (t) => (/DATA RACE/.test(t.sig || "") && t.kind === "always-fails" ? "data race (the race detector reports it on every schedule)" : `${t.kind}${t.baselineChaos0 ? ` (chaos 0: ${t.baselineChaos0})` : ""}`);
    for (const t of rows) L.push(`| \`${t.pkg}\` | \`${t.test}\` | ${kindOf(t)} | ${t.failSeeds.slice(0, 8).join(", ")}${t.failSeeds.length > 8 ? ", ..." : ""} | ${t.failSeeds.length}/${t.runs} | ${(t.assert || t.sig || "test failure").replace(/\|/g, "\\|").slice(0, 100)} |`);
    L.push(``, `Replay (bit-for-bit, prints the full guest output; expected hash in brackets):`, "```sh");
    for (const t of rows) L.push(`${t.replay}   # ${t.test} [${t.hash}]`);
    L.push("```");
    const t0 = rows[0];
    if (t0?.huntDir) L.push(``, `Why it fails (shrinks the schedule to the preemptions that matter; seconds to a minute):`, "```sh", `${CMD} explain --from ${rel(t0.huntDir)} --seed ${t0.failSeeds[0]}`, "```");
    if (t0?.initrd) L.push(``, `After a fix, rebuild the package and check the failing seeds plus fresh ones on the new build:`, "```sh",
      `${CMD} build ${t0.pkg} --test${rep.tags ? ` --tags ${rep.tags}` : ""}${rep.race ? " --race" : ""} -o .exhumo/fixed`,
      `${CMD} verify-fix ${rel(t0.initrd)} .exhumo/fixed/${basename(t0.pkg)}.test${rep.race ? ".race" : ""}.cpio.gz --from ${rel(t0.results)} -- ${rep.testArgs.join(" ")}`, "```");
  }
  // the schedule rotation (lib/rotate.mjs): which schedules each package was given, and the one that found it
  for (const p of rep.packages.filter((x) => x.rotation && (x.rotation.length > 1 || x.rotation[0]?.starved))) L.push(``, `Schedules tried for \`${p.pkg}\`: ${p.rotation.map((x) => `${x.flags === "default" ? "default" : `\`${x.flags}\``} ${x.starved ? `stopped after ${x.runs} seeds (cannot progress on 1 vCPU)` : `${x.fail}/${x.runs} failing`}${x.found ? " (found)" : ""}`).join(", ")}.`);
  for (const p of rep.packages.filter((p) => p.error)) L.push(``, `Build error in \`${p.pkg}\`:`, "```", p.error, "```");
  L.push(``, `Each seed is a deterministic schedule: the replay command reproduces the same run bit-for-bit (same output hash) on the same binary.`);
  return L.join("\n") + "\n";
}

// ---------------------------------------------------------------- redact (optional Go tooling)
const CONTRIB = fileURLToPath(new URL("../contrib/capture-redact", import.meta.url));
export async function cmdRedact({ pos, rest }) {
  const { spawnSync } = await import("node:child_process");
  const tool = pos[0] === "leakscan" ? "leakscan" : "redact";
  let a = [...rest];
  if (tool === "redact" && !a.some((x) => /^--?rules(=|$)/.test(x))) a = ["-rules", join(CONTRIB, "rules", "default.json"), ...a];
  const { goEnv } = await import("./build.mjs");
  // build once into the user's cache dir, then run with the caller's cwd (relative -in/-out paths keep working)
  const bin = join(resolve(process.env.EXHUMO_HOME || ".exhumo"), "tools", tool);
  mkdirSync(join(bin, ".."), { recursive: true });
  const env = { ...process.env, GOFLAGS: "", GOTOOLCHAIN: process.env.GOTOOLCHAIN || "local", CGO_ENABLED: "0" };
  const b = spawnSync(process.env.EXHUMO_GO || "go", ["build", "-trimpath", "-o", bin, `./cmd/${tool}`], { cwd: CONTRIB, env, encoding: "utf8" });
  if (b.error || b.status) throw new Error(`could not build the ${tool} tool (needs Go 1.24+): ${(b.stderr || b.error?.message || "").trim()}`);
  const r = spawnSync(bin, a, { stdio: "inherit" });
  return { code: r.status ?? 3, result: { tool, exitCode: r.status } };
}

// ---------------------------------------------------------------- doctor
export async function cmdDoctor({ opt: o }) {
  const { checkUnkernel, PIN } = await import("./unkernel-pin.mjs");
  const { patchUnkernel } = await import("./patch-unkernel.mjs");
  const { execFileSync } = await import("node:child_process");
  const rows = [];
  const add = (name, ok, detail) => rows.push({ name, ok, detail });
  add("node", +process.versions.node.split(".")[0] >= 24, process.env.__EXHUMO_FROM_NODE ? `${process.version} (${process.execPath}), picked automatically: the default node is ${process.env.__EXHUMO_FROM_NODE}, too old for the engine` : process.version);
  try { const c = checkUnkernel(); add("unkernel", c.ok, c.ok ? `${c.version}, unkernel.wasm sha256 ${c.wasmSha256.slice(0, 16)}... (pinned)` : c.problems.join("; ")); }
  catch (e) { add("unkernel", false, e.message); }
  try { const st = patchUnkernel().status; add("leak fix", !st.startsWith("NOT"), st); } catch (e) { add("leak fix", false, e.message); }
  { const { listSdks, sdkDirs, goInstallHint } = await import("./gosdk.mjs"); const k = listSdks();
    try { add("go (optional: build, flaky)", true, execFileSync(process.env.EXHUMO_GO || "go", ["version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()); }
    catch { add("go (optional: build, flaky)", k.length ? true : null, k.length ? `no go on the PATH; build and flaky use ${k[0].version} (${k[0].root})` : `not found. ${goInstallHint().replace(/\n\s*/g, "\n")}`); }
    add("Go SDKs (optional: --go, newer go.mod)", null, k.length ? `${k.map((x) => x.version).join(", ")} (${sdkDirs().join(", ")})` : `none in ${sdkDirs().join(", ")} (only the default go builds)`); }
  { const tc = raceToolchain(); add("aarch64 C cross compiler (optional: -race)", tc ? true : null, tc ? `${tc.cc}: ${tc.version}` : `not found: ${RACE_HINT}`); }
  try { execFileSync("llvm-symbolizer", ["--version"], { stdio: "ignore" }); add("llvm-symbolizer (optional: explain)", true, "found"); } catch { add("llvm-symbolizer (optional: explain)", null, "not found: explain and record use the bundled Go symbolizer (pclntab + DWARF of the test binary)"); }
  const bad = rows.filter((r) => r.ok === false);
  const text = rows.map((r) => `${r.ok === true ? "ok  " : r.ok === false ? "FAIL" : "--  "} ${r.name}: ${String(r.detail).replace(/\n/g, "\n       ")}`).join("\n") + `\n${bad.length ? `${bad.length} problem(s)` : "ready"} (expected unkernel ${PIN.version})`;
  return { code: bad.length ? 1 : 0, result: { checks: rows }, text };
}

// ---------------------------------------------------------------- gallery
export async function cmdGallery({ pos, opt: o }) {
  const G = await import("./gallery.mjs");
  const refs = G.loadRefs();
  const sub = pos[0] || "list";
  const fmtParams = (p) => `--chaos ${p.chaos} --jump ${p.jump}`;
  if (sub === "list") {
    const rows = refs.cases.map((c) => {
      const b = G.locateImage(c.buggy, o), f = G.locateImage(c.fixed, o);
      const st = (x) => (!x.path ? "not here" : x.ok ? "ok" : "SHA-256 MISMATCH");
      return { case: c.case, issue: c.issue, crash: c.crash, seed: c.buggy.seed, hash: c.buggy.hash, buggyImage: st(b), fixedImage: st(f) };
    });
    const text = [`exhumo replay gallery (${refs.cases.length} real bugs; engine ${refs.engine.model}, unkernel ${refs.engine.unkernel})`, "",
      ...rows.map((r) => `  ${r.case.padEnd(16)} ${r.issue.padEnd(22)} seed ${String(r.seed).padEnd(4)} hash ${r.hash}  image: ${r.buggyImage}`), "",
      "replay one: exhumo gallery replay <case> [--fixed]     check all present images: exhumo gallery verify",
      `images not here: build them with ${fileURLToPath(new URL("../examples/real-bugs/build.sh", import.meta.url))} (byte-identical to the published ones), or pass --images <dir>`].join("\n");
    return { code: 0, result: { cases: rows }, text };
  }
  const replayEntry = async (c, which) => {
    const e = c[which]; const img = G.locateImage(e, o);
    if (!img.path) throw new Error(`${e.file} not found (looked in ${G.imageDirs(o).join(", ")}). Build it: ${fileURLToPath(new URL("../examples/real-bugs/build.sh", import.meta.url))} ${c.case} ${which}`);
    if (!img.ok) throw new Error(`${img.path}: SHA-256 ${img.sha256} but the gallery image is ${e.sha256}. A different image gives different seeds.`);
    const clock = canonClock(refs.engine.params.clock ?? refs.engine.model ?? DEFAULT_CLOCK); // published hashes: always their own clock
    const shown = relative(process.cwd(), img.path); const cmd = `${CMD} replay ${/\s/.test(img.path) ? `'${img.path}'` : shown.length < img.path.length && !shown.startsWith("../../") ? shown : img.path} --seed ${e.seed}${clock !== DEFAULT_CLOCK ? ` --clock ${clock}` : ""} ${fmtParams(refs.engine.params)} --expect ${e.hash} -- ${c.args.join(" ")}`;
    if (!o.json && !o.quiet) process.stderr.write(`${c.case} (${which}): ${cmd}\n`);
    const r = await cmdReplay({ pos: [img.path], opt: { ...o, seed: String(e.seed), clock, chaos: String(refs.engine.params.chaos), jump: String(refs.engine.params.jump), expect: e.hash, out: o.out ? join(o.out, `${c.case}-${which}`) : undefined }, rest: c.args });
    return { ...r, entry: e, command: cmd };
  };
  if (sub === "replay") {
    const c = G.findCase(refs, pos[1] || "");
    if (!c) throw new Error(`no gallery case ${pos[1] ?? ""} (have: ${refs.cases.map((x) => x.case).join(", ")})`);
    const r = await replayEntry(c, o.fixed ? "fixed" : "buggy");
    const want = r.entry.status;
    // the gallery verdict first, then the replay's failure lines and its console (lib/console.mjs)
    const head = r.result.hash === r.entry.hash ? `exhumo gallery: ${c.issue} reproduced bit for bit: seed ${r.entry.seed}, hash ${r.result.hash} (expected ${r.entry.hash}), status ${r.result.status}${r.result.status !== want ? ` (EXPECTED ${want})` : ""}` : `exhumo gallery: HASH MISMATCH for ${c.issue}: got ${r.result.hash}, expected ${r.entry.hash} (seed ${r.entry.seed}, status ${r.result.status}). Please report it with your run.json, OS, CPU and node --version.`;
    const b = r.block;
    const next = !o.fixed && r.result.hash === r.entry.hash ? [`  the fix: ${CMD} gallery replay ${c.case} --fixed`] : [];
    const text = [head, ...failureLines(b.failure), b.console.head, ...next].join("\n") + b.console.body;
    return { ...r, code: r.result.hash !== r.entry.hash ? 2 : r.result.status === want ? 0 : 1, text, result: { ...r.result, case: c.case, expectedStatus: want, command: r.command } };
  }
  if (sub === "verify") {
    const res = [];
    for (const c of refs.cases) for (const which of ["buggy", "fixed"]) {
      const img = G.locateImage(c[which], o);
      if (!img.path) { res.push({ case: c.case, which, state: "skipped (image not here)" }); continue; }
      try { const r = await replayEntry(c, which); res.push({ case: c.case, which, state: r.result.hash === c[which].hash && r.result.status === c[which].status ? "ok" : "MISMATCH", hash: r.result.hash, expected: c[which].hash, status: r.result.status }); }
      catch (e) { res.push({ case: c.case, which, state: `error: ${e.message.split("\n")[0]}` }); }
    }
    const bad = res.filter((r) => r.state !== "ok" && !r.state.startsWith("skipped"));
    return { code: bad.length ? 2 : 0, result: { entries: res }, text: res.map((r) => `${r.state.padEnd(8)} ${r.case} ${r.which}${r.hash ? ` hash ${r.hash} (expected ${r.expected})` : ""}`).join("\n") };
  }
  throw new Error(`gallery ${sub}: use list, replay <case> [--fixed] or verify`);
}

// ---------------------------------------------------------------- atlas (Crash Atlas lookup; no engine run)
// Atlas directories: --atlas or EXHUMO_ATLAS, a ':'-separated list of directories or the names "public" (the public
// atlas bundled in the package: public families only) and "team" (the team's private atlas, $EXHUMO_HOME/atlas-team,
// default ~/.exhumo/atlas-team: its embargoed/private families never leave it). Default: public:team.
export const PUBLIC_ATLAS = fileURLToPath(new URL("../atlas/public", import.meta.url));
export function atlasDirs(o = {}) {
  const home = process.env.EXHUMO_HOME || join(process.env.HOME || ".", ".exhumo");
  const spec = String(o.atlas || process.env.EXHUMO_ATLAS || "public:team");
  const dirs = spec.split(":").filter(Boolean).map((d) => d === "public" ? PUBLIC_ATLAS : d === "team" ? join(home, "atlas-team") : resolve(d));
  return [...new Set(dirs)].filter((d) => existsSync(join(d, "families.jsonl")));
}
export async function cmdAtlas({ pos, opt: o }) {
  const sub = pos[0];
  if (sub === "search" || sub === "build-site") return (await import("./atlas-search-cli.mjs")).cmdAtlasSearch({ pos, opt: o });
  if (sub !== "lookup" && sub !== "stats") throw new Error("usage: exhumo atlas lookup [<file>|-] [--atlas dir[:dir]] [--public-only] [--k N] | exhumo atlas stats | exhumo atlas search [<file>|-] | exhumo atlas build-site [-o dir]");
  const { loadAtlas } = await import("./atlas/atlas.mjs");
  const dirs = atlasDirs(o);
  if (!dirs.length) return { code: 3, result: { error: "no atlas found" }, text: "no atlas found (--atlas or EXHUMO_ATLAS: dirs or public/team, default public:team)" };
  const atlas = loadAtlas(dirs, o["public-only"] ? { visibility: ["public"] } : undefined);
  if (sub === "stats") return { code: 0, result: { dirs, ...atlas.size }, text: `${atlas.size.families} families, ${atlas.size.signatures} signatures, ${atlas.size.obs} observations (${dirs.join(", ")})` };
  const src = pos[1] && pos[1] !== "-" ? readFileSync(pos[1], "utf8") : readFileSync(0, "utf8");
  const r = atlas.lookup(src, { k: Math.min(20, +(o.k || 5)) });
  const t = r.matches[0]; const L = t?.library || {}; const af = L.affected || {};
  const lines = [`${r.verdict} (${r.ms} ms)`];
  for (const m of r.matches) lines.push(`  ${m.score.toFixed(3)}  ${m.id}  [${m.visibility}]  ${m.title}`);
  if (t && r.verdict === "known family") {
    if (L.module) lines.push(`seen in ${L.module} ${af.lastBadSeen || "?"}${af.firstFixed ? `, fixed in ${af.firstFixed}` : ""}${L.fixRef ? ` (${L.fixRef}, ${L.fixCommit})` : ""}`);
    if (t.replay?.seed != null) lines.push(`replay: exhumo replay <${t.replay.image}> --seed ${t.replay.seed}${t.replay.hash ? ` --expect ${t.replay.hash}` : ""} -- ${(t.replay.args || []).join(" ")}   (image ${t.replay.digest || "digest unknown"})`);
    if (t.prior?.exemplars) lines.push(`scenario prior: ${t.prior.exemplars.slice(0, 2).map((e) => Object.entries(e).map(([k, v]) => `${k}=${v}`).join(" ")).join(" | ")}`);
    for (const s of t.siblings || []) lines.push(`sibling: ${s.family} (${s.relation}; killed by the same fix: ${s.fixKills ?? "unknown"})`);
  }
  return { code: r.verdict === "known family" ? 0 : 1, result: r, text: lines.join("\n") };
}
