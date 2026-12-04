// Seed search coordinator: splits a seed list into chunks, runs each chunk in a fresh engine child process
// (bounded RSS, one V8 warm-up per chunk), J children in parallel, streams per-seed records to results.jsonl.
import { spawn } from "node:child_process";
import { writeFileSync, appendFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { setPriority, availableParallelism, freemem } from "node:os";
import { dirname, join, resolve, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { sha12, extractFromInitrd, assertImageStarts, ImageStartError, REBUILD_HINT } from "./build.mjs";
import { goVersionOfImage } from "./gosdk.mjs";
import { patchUnkernel } from "./patch-unkernel.mjs";
import { parkParams, parkFlags } from "./park.mjs";
import { parsePP, ppFlag } from "./pp.mjs";
import { parseSMP, smpFlag, SMP_CLOCK } from "./smp.mjs";
import { parseSick, sickFlag } from "./sick.mjs";

// The leak fix is applied by npm postinstall; installs with --ignore-scripts (or pnpm) skip it, so apply it lazily.
let patchState = null;
function ensurePatched() {
  if (patchState) return patchState;
  try { patchState = patchUnkernel().status; } catch (e) { patchState = `NOT patched: ${e.message}`; }
  if (patchState.startsWith("NOT")) process.stderr.write(`exhumo: warning: unkernel leak fix ${patchState}\n`);
  return patchState;
}

// EXHUMO_TEST_ENGINE: a stand-in engine for tests (test/fixtures/fake-engine.mjs simulates chunks killed by the OOM killer)
const ENGINE = process.env.EXHUMO_TEST_ENGINE || join(dirname(fileURLToPath(import.meta.url)), "engine.mjs");
export const NODE = process.execPath;

/** "1..20", "7", "1,3,9", "1..10,50..55" -> [numbers] */
export function parseSeeds(spec) {
  if (Array.isArray(spec)) return spec.map(Number);
  const out = [];
  for (const part of String(spec).split(",").map((s) => s.trim()).filter(Boolean)) {
    const m = part.match(/^(\d+)(?:\.\.|-)(\d+)$/);
    if (m) { for (let s = +m[1]; s <= +m[2]; s++) out.push(s); }
    else if (/^\d+$/.test(part)) out.push(+part);
    else throw new Error(`bad seed spec "${part}" (use 1..20, 7 or 1,3,9)`);
  }
  return [...new Set(out)];
}

export const defaultJobs = () => Math.max(1, Math.min(availableParallelism(), Math.floor(freemem() / (450 * 2 ** 20))));

/**
 * Virtual clocks. exhumo-clock-1 (the default, and the clock of every published hash) advances time on every
 * performance.now() call; chaos jumps provide the preemption pressure. faithful and explore are profiles of
 * exhumo-clock-2 (lib/clock2.mjs): time follows the guest's instruction count, so a run no longer depends on how
 * the host calls the clock. faithful: near-native speed with per-syscall costs; explore: a slow CPU with a seeded
 * speed spread, which moves timers relative to the work. Both default to chaos 0.
 * exhumo-park-1 (opt-in, lib/park.mjs): exhumo-clock-1 plus a canonical park schedule (a snapshot point at guest clock
 * reads K, 2K, ... in every run, resumed in place), so a snapshot kept at a park point restores to the very same run.
 * Its hashes are its own (the park points are part of the schedule); exhumo-clock-1 runs are untouched.
 */
export const DEFAULT_CLOCK = "exhumo-clock-1";
export const PARK_CLOCK = "exhumo-park-1";
export const CLOCKS = ["exhumo-clock-1", "faithful", "explore", PARK_CLOCK];
/** Other names of the same clocks (same hashes), accepted wherever a clock is read. None today. */
export const CLOCK_ALIASES = {};
export const canonClock = (c) => (typeof c === "string" && Object.hasOwn(CLOCK_ALIASES, c) ? CLOCK_ALIASES[c] : c);
export { SMP_CLOCK };
export function normClock(c) {
  if (c === undefined || c === null || c === "") return DEFAULT_CLOCK;
  if (c === SMP_CLOCK) return SMP_CLOCK; // implied by --smp (engineParams checks that --smp is given)
  const s = canonClock(String(c));
  if (!CLOCKS.includes(s)) throw new Error(`--clock must be ${CLOCKS.join(", ")} (not ${s})`);
  return s;
}

/** Engine parameters that define a schedule. Everything a replay needs, the clock included. */
export function engineParams(o) {
  // deterministic SMP (lib/smp.mjs): opt-in, its own clock (exhumo-smp-1) and engine; absent = nothing below changes
  const smp = parseSMP(o.smp);
  // sick-CI machine (lib/sick.mjs): opt-in, a schedule parameter of its own (absent = off; old params unchanged)
  const sick = parseSick(o.sick);
  if (sick && smp) throw new Error("--sick does not combine with --smp yet: use --sick with the default clock or --clock explore");
  if (smp) {
    const c0 = normClock(o.clock);
    if (c0 !== DEFAULT_CLOCK && c0 !== SMP_CLOCK) throw new Error(`--smp is a clock of its own (${SMP_CLOCK}): drop --clock ${c0}`);
    if (o.at) throw new Error("--smp runs in boot mode only: drop --at");
    if (parsePP(o.pp)) throw new Error("--smp does not take --pp (vCPU quanta already preempt at exact instructions; Q is set with --smp q=min..max)");
    const p = { mode: "boot", at: null, clock: SMP_CLOCK, chaos: 0, jump: 0, mem: +(o.mem ?? 256), kenv: o.kenv || "", smp };
    if (o.tmo) p.tmo = +o.tmo;
    return p;
  }
  if (normClock(o.clock) === SMP_CLOCK) throw new Error(`--clock ${SMP_CLOCK} needs --smp N`);
  const clock = normClock(o.clock);
  const step1 = clock === DEFAULT_CLOCK || clock === PARK_CLOCK; // both draw every performance.now() (chaos jumps)
  const p = { mode: o.at ? "fork" : "boot", at: o.at || null, clock, chaos: +(o.chaos ?? (step1 ? 0.05 : 0)), jump: +(o.jump ?? 4), step: +(o.step ?? 0.02), jitter: +(o.jitter ?? 1), mem: +(o.mem ?? 256), kenv: o.kenv || "" };
  if (clock === PARK_CLOCK) {
    if (p.mode === "fork") throw new Error(`--clock ${PARK_CLOCK} runs in boot mode only (its park points are the snapshots): drop --at`);
    Object.assign(p, parkParams(o));
  }
  // precision preemption (lib/pp.mjs): opt-in, a schedule parameter of its own (absent = off; old params unchanged)
  const pp = parsePP(o.pp);
  if (pp) {
    if (clock === DEFAULT_CLOCK) throw new Error(`--pp needs --clock explore, faithful or ${PARK_CLOCK} (it stops the emulator at an exact instruction; ${DEFAULT_CLOCK} keeps its published schedules)`);
    p.pp = pp;
  }
  if (sick) {
    if (clock === PARK_CLOCK) throw new Error(`--sick does not combine with --clock ${PARK_CLOCK}: use the default clock or --clock explore`);
    if (p.mode === "fork") throw new Error("--sick runs in boot mode only: drop --at");
    p.sick = sick;
  }
  if (o.tmo) p.tmo = +o.tmo;
  return p;
}
/** schedule parameters -> engine config: exhumo-clock-1 is the engine's step clock, the others are insn-clock profiles */
export function engineConfig(p) {
  const { clock, ...rest } = p;
  if (p.smp) return rest; // lib/smp-engine.mjs (engine.mjs hands over on config.smp)
  const c = normClock(clock);
  return c === DEFAULT_CLOCK ? rest : c === PARK_CLOCK ? { ...rest, clock: "park" } : { ...rest, profile: clock };
}

/** Seeds forked from one snapshot that all give the same run: the fork point is past the last timer-sensitive moment. */
export const FORK_COLLAPSE_N = 8;
export function forkCollapseWarning(recs, p) {
  if (p.mode !== "fork") return null;
  const r0 = recs.filter((r) => !r.rep);
  if (r0.length < FORK_COLLAPSE_N) return null;
  const hashes = new Set(r0.map((r) => r.hash));
  if (hashes.size !== 1) return null;
  return `all ${r0.length} seeds forked at ${p.at} gave the same run (hash ${r0[0].hash}): the fork point is after the moment where schedules diverge, so the seeds explore nothing. Use an earlier --at (an earlier out:/line: trigger or a smaller vms:), or hunt without --at.`;
}

/** How the user invoked exhumo, for printed commands they can copy: "npx exhumo" under npx, else "exhumo". */
export const CMD = process.env.EXHUMO_CMD || (process.env.npm_command === "exec" ? "npx exhumo" : "exhumo");
const q = (s) => (/^[\w@%+=:,./-]+$/.test(String(s)) ? String(s) : `'${String(s).replace(/'/g, `'\\''`)}'`);
export function replayCommand(initrd, seed, p, args, expect = null) {
  const f = [`${CMD} replay ${q(initrd)} --seed ${q(seed)}`]; // every value quoted: a capsule or bundle is a stranger's file
  if (p.smp) {
    f.push(smpFlag(p.smp));
    if (p.mem !== 256) f.push(`--mem ${q(p.mem)}`);
    if (p.kenv) f.push(`--kenv ${q(p.kenv)}`);
    if (expect) f.push(`--expect ${q(expect)}`);
    return `${f.join(" ")} -- ${args.map(q).join(" ")}`.trim();
  }
  if (normClock(p.clock) !== DEFAULT_CLOCK) f.push(`--clock ${q(p.clock)}`);
  f.push(`--chaos ${q(p.chaos)}`, `--jump ${q(p.jump)}`);
  if (p.step !== 0.02) f.push(`--step ${q(p.step)}`);
  if (p.jitter !== 1) f.push(`--jitter ${q(p.jitter)}`);
  if (p.mem !== 256) f.push(`--mem ${q(p.mem)}`);
  if (p.at) f.push(`--at ${q(p.at)}`);
  if (normClock(p.clock) === PARK_CLOCK) f.push(...parkFlags(p));
  if (p.pp) f.push(ppFlag(p.pp));
  if (p.sick) f.push(sickFlag(p.sick));
  if (p.kenv) f.push(`--kenv ${q(p.kenv)}`);
  if (expect) f.push(`--expect ${q(expect)}`);
  return `${f.join(" ")} -- ${args.map(q).join(" ")}`.trim();
}

function child(cfg, niceness, onLine) {
  const ch = spawn(NODE, [ENGINE, JSON.stringify(cfg)], { stdio: ["ignore", "pipe", "pipe"] });
  if (niceness) try { setPriority(ch.pid, niceness); } catch {}
  let buf = "", err = "";
  ch.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.startsWith("{")) try { onLine(JSON.parse(l)); } catch {} } });
  ch.stderr.on("data", (d) => { err += d; if (err.length > 20000) err = err.slice(-10000); });
  const done = new Promise((res) => ch.on("close", (code, sig) => res({ code, sig, err })));
  return { ch, done };
}

/**
 * Guest memory errors: the guest (not the host) ran out of RAM or of tmpfs space (tmpfs lives in guest RAM). Returns
 * the matching evidence or null. rec: an engine record; its saved output is read when there is one.
 */
export const MEM_STEPS = [256, 512, 1024];
const MEM_ERR = [/fatal error: runtime: out of memory/, /runtime: (?:cannot allocate memory|out of memory)/, /Out of memory: Kill/, /invoked oom-killer/, /[Cc]annot allocate memory/, /no space left on device/, /ENOMEM/,
  // etcd preallocates its WAL segments (64 MiB each, per member) in the guest's tmpfs, which lives in guest RAM
  /panic: failed to create WAL/];
export function memoryError(rec, text = null) {
  if (!rec || rec.status === "ok") return null;
  if (text === null && rec.output && existsSync(rec.output)) try { text = readFileSync(rec.output, "utf8"); } catch {}
  const hay = `${text ?? ""}\n${rec.sig ?? ""}\n${rec.last ?? ""}`;
  for (const re of MEM_ERR) { const m = hay.match(re); if (m) return m[0]; }
  if (rec.exit === 9) return "killed by SIGKILL (guest OOM killer)";
  // --smp only: a Go test binary that exits non-zero without printing anything (only /init's own line) did not get
  // the memory it needs for N vCPUs (seen at 256 MiB; the same seeds pass at 512 MiB)
  if (rec.smpParams && rec.exit && text !== null && text.split(/\r?\n/).filter((l) => l.trim() && !/^\[|KA_DONE/.test(l)).every((l) => /^init: /.test(l))) return "the program exited without any output (--smp needs more guest memory)";
  return null;
}
export const memHint = (mem, why) => `the guest ran out of memory at ${mem} MiB (${why}): give it more with --mem ${mem * 2} (guest memory is part of a seed's identity: replays need the same --mem)`;

/**
 * The guest's program never started: /init's execve of /prog failed (it prints "execve: errno=N" and exits 127), or
 * the runtime runner's execve of the interpreter did. Every seed of such an image ends the same way, so it says
 * nothing about the program. Returns the reason or null. rec: an engine record (its saved output is read if needed).
 */
const ERRNO = { 2: "ENOENT: /prog or its ELF interpreter is missing; a dynamically linked binary? the guest has no libc", 8: "ENOEXEC: exec format error, /prog is not an aarch64 executable", 12: "ENOMEM", 13: "EACCES: permission denied", 7: "E2BIG: argument list too long" };
export function startFailure(rec, text = null) {
  if (!rec || rec.status === "ok" || rec.exit !== 127 * 256) return null;
  if (text === null) {
    text = rec.last || "";
    if (rec.output && existsSync(rec.output)) try { text = readFileSync(rec.output, "utf8").slice(0, 8192) + "\n" + text; } catch {}
  }
  let m = /^execve: errno=(\d+)\s*$/m.exec(text);
  if (m) return `execve of /prog failed with errno ${m[1]}${ERRNO[m[1]] ? ` (${ERRNO[m[1]]})` : ""}: the program never ran`;
  m = /^exhumo runner: execve (\S+) failed \(errno (\d+)\)/m.exec(text);
  if (m) return `execve of ${m[1]} failed with errno ${m[2]}${ERRNO[m[2]] ? ` (${ERRNO[m[2]]})` : ""}: the program never ran`;
  if (/^exhumo runner: \/etc\/exhumo-argv missing/m.test(text)) return "the runtime image has no /etc/exhumo-argv: the program never ran";
  return null;
}

/**
 * runSeeds(o) -> summary. Without --mem (o.mem undefined) the guest memory is sized automatically: the hunt starts at
 * 256 MiB, and if its first seed fails with a guest memory error (memoryError) it is stopped and run again from the
 * start at 512, then 1024 MiB. The memory used is a schedule parameter (params.mem, every record's mem, printed replay
 * commands); summary.memAuto / run.json memAuto say what was tried. o.autoMem === false (replays) disables it.
 */
export async function runSeeds(o) {
  if ((o.mem !== undefined && o.mem !== null && o.mem !== "") || o.autoMem === false) return runSeedsOnce(o);
  const s0 = parseSeeds(o.seeds ?? "1..20")[0]; const tried = [];
  // o.memFloor (the schedule rotation): start the sizing there, not at 256 MiB (a test that needed 1 GiB on one vCPU)
  const STEPS = o.memFloor ? (MEM_STEPS.filter((m) => m >= o.memFloor).length ? MEM_STEPS.filter((m) => m >= o.memFloor) : [o.memFloor]) : MEM_STEPS;
  for (let i = 0; i < STEPS.length; i++) {
    const mem = STEPS[i], last = i === STEPS.length - 1; let hit = null;
    const memAuto = { tried: [...tried.map((t) => t.mem), mem], mem, ...(tried.length ? { why: tried.map((t) => `${t.mem} MiB: seed ${s0} ${t.why}`) } : {}) };
    const s = await runSeedsOnce({ ...o, mem, memAuto, abortIf: last ? null : (r) => (r.seed === s0 && !r.rep && (hit = memoryError(r)) ? true : false) });
    if (!hit) return s;
    tried.push({ mem, why: hit });
    process.stderr.write(`exhumo: guest memory: seed ${s0} ran out of memory at ${mem} MiB (${hit}); hunting again at ${STEPS[i + 1]} MiB (set --mem to choose)\n`);
  }
}

/**
 * runSeedsOnce(o) -> summary. o: { initrd, args, seeds, jobs, chunk, at, clock, chaos, jump, step, jitter, mem, kenv, tmo,
 *   oracle: [patterns], match: regex, outDir, save, stopOnFirst, nice, onRecord(rec), onProgress(summary), label }
 */
async function runSeedsOnce(o) {
  ensurePatched();
  const initrd = resolve(o.initrd); const args = o.args || [];
  assertImageStarts(initrd); // a /prog that cannot run (package archive, empty, x86-64, missing): no seed is run
  const seeds = parseSeeds(o.seeds ?? "1..20");
  const p = engineParams(o);
  const outDir = resolve(o.outDir || `.exhumo/runs/${new Date().toISOString().replace(/[:.]/g, "-")}`);
  mkdirSync(outDir, { recursive: true });
  const resultsFile = join(outDir, o.resultsName || "results.jsonl");
  if (!o.append || !existsSync(resultsFile)) writeFileSync(resultsFile, "");
  const base = { initrd, args, ...engineConfig(p), oracle: o.oracle || null, match: o.match || null, outdir: join(outDir, "out"), save: o.save || "fail", reps: o.reps || 1 };
  const t0 = Date.now(); let hdr = null; const recs = []; const errors = [];
  // fork mode: build the snapshot once; every chunk then restores the very same bytes
  if (p.mode === "fork") {
    base.snapfile = join(outDir, "snap");
    if (!existsSync(base.snapfile)) {
      const c = child({ ...base, seeds: [] }, o.nice, (r) => { if (r.hdr) hdr = r; if (r.error) errors.push(r.error); });
      await c.done;
      if (errors.length || !hdr) throw new Error(`snapshot build failed: ${errors[0] || "no header"}`);
    }
  }
  const jobs = Math.max(1, +(o.jobs || defaultJobs()));
  // fresh engine process per chunk: the leak fix (patch-unkernel.mjs) keeps RSS flat across seeds, and chunking bounds
  // whatever an unpatched or future unkernel would still leak; big guests get smaller chunks
  const maxChunk = p.mem > 256 ? 8 : 20;
  const chunk = Math.max(1, +(o.chunk || Math.min(maxChunk, Math.ceil(seeds.length / jobs)) || 1));
  const queue = []; for (let i = 0; i < seeds.length; i += chunk) queue.push({ list: seeds.slice(i, i + chunk), retry: false });
  const live = new Set(); let stop = false, aborted = false, notStarted = null, stopReason = null;
  const stopIf = o.makeStopIf ? o.makeStopIf() : o.stopIf; // a fresh check per attempt (guest memory sizing reruns)
  // planned vs completed: a chunk that dies (OOM killer, crash) loses its remaining seeds without any record. Every
  // chunk is checked when it ends; its missing seeds are re-run once in a fresh process, and seeds still missing after
  // that are reported as `lost` (an error), so no verdict is ever drawn from fewer runs than planned without saying so.
  const reps = Math.max(1, +(o.reps || 1)); const got = new Map(); const lost = [], retried = []; const killed = new Set();
  const manifest = { tool: "exhumo", version: 1, created: new Date().toISOString(), initrd, initrdSha: sha12(initrd), goVersion: goVersionOfImage(initrd, extractFromInitrd), args, clock: p.clock, params: p, oracle: o.oracle || null, match: o.match || null, seeds: o.seedsSpec || String(o.seeds ?? "1..20"), label: o.label || null, target: o.target || null, ...(o.memAuto ? { memAuto: o.memAuto } : {}) };
  const summarize = (final = false) => summary(recs, { outDir, resultsFile, manifest, hdr, t0, initrd: o.displayInitrd || initrd, args, p, final, errors, total: seeds.length, lost, retried, stopped: stop });
  await new Promise((resolveAll) => {
    const pump = () => {
      while (!stop && live.size < jobs && queue.length) {
        const { list, retry } = queue.shift();
        const c = (o.spawnChunk || child)({ ...base, seeds: list, stopOnMatch: !!o.stopOnFirst }, o.nice, (r) => {
          if (r.hdr) { hdr ??= r; return; }
          if (r.error) { errors.push(r.error); return; }
          if (r.seed === undefined) return;
          got.set(r.seed, (got.get(r.seed) || 0) + 1);
          r.mem = p.mem; // guest memory: part of the seed's identity (a replay needs the same --mem)
          if (p.pp) r.ppParams = p.pp;
          if (p.smp) r.smpParams = p.smp;
          if (p.sick) r.sickParams = p.sick;
          recs.push(r); appendFileSync(resultsFile, JSON.stringify(r) + "\n");
          // the program never started (execve failed in the guest): no seed of this image can say anything, stop now
          if (!notStarted && (notStarted = startFailure(r))) { stop = true; aborted = true; for (const x of live) { killed.add(x); x.ch.kill("SIGKILL"); } return; }
          if (notStarted) return;
          // guest memory probe: this attempt is dropped (and run again with more memory), so its records are not shown
          if (o.abortIf?.(r)) { stop = true; aborted = true; for (const x of live) { killed.add(x); x.ch.kill("SIGKILL"); } return; }
          if (aborted) return;
          o.onRecord?.(r, p);
          // o.stopIf(rec) -> a reason: end this hunt now (the schedule rotation's "cannot progress on 1 vCPU" check)
          if (!stop && stopIf) { const why = stopIf(r); if (why) { stop = true; stopReason = why; for (const x of live) { killed.add(x); x.ch.kill("SIGKILL"); } return; } }
          if (o.stopOnFirst && r.match) { stop = true; for (const x of live) if (x !== c) { killed.add(x); x.ch.kill("SIGKILL"); } }
        });
        live.add(c);
        c.done.then(({ code, sig, err }) => {
          live.delete(c);
          const ours = killed.has(c) || (stop && (o.stopOnFirst || aborted));
          const missing = ours ? [] : list.filter((sd) => (got.get(sd) || 0) < reps);
          if (!ours && (code || sig || missing.length)) {
            const how = sig ? `killed by ${sig}${sig === "SIGKILL" ? " (out of memory?)" : ""}` : code ? `exit ${code}` : "ended early";
            const what = `engine process for seeds ${list.length > 6 ? `${list.slice(0, 6).join(",")},...` : list.join(",")} ${how}: ${missing.length}/${list.length} seeds without a result`;
            if (missing.length && !retry) {
              // drop partial reps of the missing seeds, then run them again once in a fresh process
              for (let i = recs.length - 1; i >= 0; i--) if (missing.includes(recs[i].seed)) recs.splice(i, 1);
              for (const sd of missing) got.delete(sd);
              writeFileSync(resultsFile, recs.map((r) => JSON.stringify(r) + "\n").join(""));
              retried.push(...missing); queue.push({ list: missing, retry: true });
              process.stderr.write(`exhumo: warning: ${what}; running them again\n`);
            } else {
              lost.push(...missing);
              errors.push(`${what}${retry ? " (after a retry)" : ""}${err ? `: ${err.slice(-1500)}` : ""}`);
            }
          }
          o.onProgress?.(summarize());
          if (!live.size && (stop || !queue.length)) resolveAll(); else pump();
        });
      }
      if (!live.size && (stop || !queue.length)) resolveAll();
    };
    pump();
  });
  if (notStarted) { // no run.json: this is not a hunt (exhumo ui lists none for it)
    throw new ImageStartError(`${basename(initrd)}: ${notStarted}`, /errno 8\b/.test(notStarted) ? REBUILD_HINT : null); }
  const s = summarize(true);
  if (stopReason) { s.stopReason = stopReason; manifest.stopReason = stopReason; }
  manifest.engine = hdr; writeFileSync(join(outDir, "run.json"), JSON.stringify(manifest, null, 1));
  writeFileSync(join(outDir, "summary.json"), JSON.stringify(s, null, 1));
  return s;
}

export function summary(recs, { outDir, resultsFile, manifest, hdr, t0, initrd, args, p, final, errors = [], total, lost = [], retried = [], stopped = false }) {
  const r0 = recs.filter((r) => !r.rep);
  const bad = r0.filter((r) => r.status !== "ok"), matches = r0.filter((r) => r.match);
  const byTest = {}; for (const r of bad) for (const t of r.tests?.length ? r.tests : ["(no test name: crash/timeout)"]) (byTest[t] ||= []).push(r.seed);
  const bySig = {}; for (const r of bad) { const k = r.sig || (r.status === "TOUT" ? "timeout" : `exit ${r.exit}`); (bySig[k] ||= []).push(r.seed); }
  for (const v of [...Object.values(byTest), ...Object.values(bySig)]) v.sort((a, b) => a - b);
  const first = [...matches].sort((a, b) => a.seed - b.seed)[0] || null;
  const warnings = [forkCollapseWarning(recs, p)].filter(Boolean);
  if (final && bad.length && bad.length * 2 >= r0.length) { const me = bad.map((r) => memoryError(r)).filter(Boolean); if (me.length * 2 >= r0.length) warnings.push(memHint(p.mem, me[0])); }
  return {
    state: final ? "done" : "running", dir: outDir, results: resultsFile, runs: r0.length, total, fail: bad.length, matched: matches.length,
    // planned = total; complete = every planned seed has its result (or the hunt stopped on purpose at the first match)
    planned: total, completed: r0.length, lost: [...lost].sort((a, b) => a - b), retried: [...retried].sort((a, b) => a - b),
    complete: !lost.length && (stopped || total === undefined || r0.length >= total), ...(stopped ? { stopped: true } : {}),
    oracle: !!(manifest.oracle || manifest.match),
    failRate: r0.length ? +(bad.length / r0.length).toFixed(3) : 0,
    firstMatch: first ? { seed: first.seed, status: first.status, hash: first.hash, exit: first.exit ?? null, sig: first.sig, tests: first.tests, output: first.output, replay: replayCommand(initrd, first.seed, p, args, first.hash) } : null,
    matchSeeds: matches.map((r) => r.seed).sort((a, b) => a - b), failSeeds: bad.map((r) => r.seed).sort((a, b) => a - b),
    byTest, bySignature: bySig, params: p, clock: p.clock, ...(manifest.memAuto ? { memAuto: manifest.memAuto } : {}), engineModel: hdr?.model ?? null, snapshot: hdr?.snap ?? null, unkernel: hdr?.unkernel ?? null,
    cpuSeconds: +recs.reduce((s, r) => s + (r.cpu || 0), 0).toFixed(1), wallSeconds: +((Date.now() - t0) / 1000).toFixed(1),
    errors: errors.slice(0, 3), warnings: [...warnings, ...(lost.length ? [`${lost.length} of ${total} planned seeds have no result (engine process died: out of memory?): ${lost.slice(0, 12).join(",")}${lost.length > 12 ? ",..." : ""}`] : [])],
  };
}

export function readResults(file) {
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.seed !== undefined)
    .map((r) => (r.clock === undefined ? r : { ...r, clock: canonClock(r.clock) }));
}
