// explain for runtime images (Python, Node.js): why does this seed fail, in terms of the program's own stack traces.
// The Go/C/Rust explain shrinks the schedule's clock jumps and symbolizes the preempted machine thread; inside an
// interpreter that thread is the interpreter loop, so here the evidence comes from the runs themselves:
//   1. the failing seed is replayed (same hash: the failure is a deterministic function of the seed);
//   2. the same seed without preemption pressure (chaos 0): does the failure need the extra preemptions?
//   3. the nearest passing seed (the passing run whose output agrees longest with the failing one) and the first
//      line where the two runs part, numbers masked (timings, addresses);
//   4. the failure: exception, failing tests, the stack (project frames first), threads and asyncio tasks named
//      in the output.
import { readFileSync, existsSync, mkdirSync, writeFileSync, linkSync } from "node:fs";
import { join, resolve } from "node:path";
import { runSeeds, readResults, replayCommand } from "../hunt.mjs";
import { runtimeMeta } from "./image.mjs";
import { rtFrames, rtSignature, rtTests, userFrame, rtSection } from "./testout.mjs";
import { hostPath } from "./cli.mjs";

const lines = (out) => out.split(/\r?\n/).filter((l) => l && !/^\[|KA_DONE|^init: |^@EXHUMO_READY$/.test(l));
const mask = (l) => l.replace(/0x[0-9a-f]+/gi, "0x?").replace(/\d+(\.\d+)?/g, "N").replace(/\s+/g, " ").trim();

/** first index where a and b differ (masked); a.length if a is a prefix of b */
export function divergence(a, b) {
  const n = Math.min(a.length, b.length); let i = 0;
  while (i < n && mask(a[i]) === mask(b[i])) i++;
  return i;
}

export function concurrencyHints(out) {
  const h = [];
  for (const m of out.matchAll(/^(Exception in thread .+|Exception ignored in.+|Task was destroyed but it is pending!.*|Task exception was never retrieved.*|.*coroutine '.+' was never awaited.*|Unclosed .+|.*PytestUnraisableExceptionWarning.*|.*PytestUnhandledThreadExceptionWarning.*|.*ResourceWarning: .+|.*Warning: (?:Test|A) .+ (?:after|outlived|still running).*|.*'(?:test|it)\(\)' .*after .*|.*asynchronous activity after the test ended.*|.*Error: .*(?:after the test|test has ended|plan).*)$/gm)) h.push(m[1].trim().slice(0, 200));
  return [...new Set(h)].slice(0, 8);
}

export async function rtExplain({ from, seed, o = {}, log = () => {} }) {
  const run = JSON.parse(readFileSync(join(from, "run.json"), "utf8"));
  const meta = runtimeMeta(run.initrd);
  const rs = readResults(join(from, "results.jsonl")).filter((r) => !r.rep);
  const rec = rs.find((r) => r.seed === seed);
  const p = run.params; const sched = { at: p.at || undefined, clock: p.clock, chaos: p.chaos, jump: p.jump, step: p.step, jitter: p.jitter, mem: p.mem, kenv: p.kenv, autoMem: false };
  const out = resolve(o.out || join(from, `explain-${seed}`)); mkdirSync(out, { recursive: true });
  // the snapshot of the hunt is reused (same bytes), so no run here pays the start-up again
  // one snapshot for every run here: the hunt's if it is still there, else the one the replay below builds
  let snapSrc = p.at && existsSync(join(from, "snap")) ? from : null;
  const snapDir = (name) => { const d = join(out, name); mkdirSync(d, { recursive: true }); if (p.at && snapSrc) for (const f of ["snap", "snap.json"]) { try { linkSync(join(snapSrc, f), join(d, f)); } catch { writeFileSync(join(d, f), readFileSync(join(snapSrc, f))); } } return d; }; // a hard link: snapshots are guest-memory sized
  log(`explain (runtime ${meta?.lang || "?"}): seed ${seed}: replay`);
  const rep = await runSeeds({ ...sched, initrd: run.initrd, args: run.args || [], seeds: [seed], outDir: snapDir("replay"), save: "all", jobs: 1 });
  const r1 = readResults(rep.results)[0];
  if (p.at && !snapSrc && existsSync(join(out, "replay", "snap"))) snapSrc = join(out, "replay");
  if (!r1) throw new Error(`replay of seed ${seed} produced no result: ${rep.errors.join("; ")}`);
  const failOut = readFileSync(r1.output, "utf8");
  if (r1.status === "ok") return { ok: false, runtime: true, seed, status: r1.status, hash: r1.hash };
  log(`explain: seed ${seed} without preemption pressure (chaos 0)`);
  const c0 = await runSeeds({ ...sched, chaos: 0, initrd: run.initrd, args: run.args || [], seeds: [seed], outDir: snapDir("chaos0"), save: "all", jobs: 1 });
  const r0 = readResults(c0.results)[0];
  // nearest passing seed among up to K passing seeds of the hunt
  const K = +(o.budget || 4);
  const passing = rs.filter((r) => r.status === "ok").map((r) => r.seed).slice(0, K);
  let near = null;
  if (passing.length) {
    log(`explain: ${passing.length} passing seed(s) for the nearest passing run: ${passing.join(",")}`);
    const ps = await runSeeds({ ...sched, initrd: run.initrd, args: run.args || [], seeds: passing, outDir: snapDir("passing"), save: "all", jobs: 1 });
    const fl = lines(failOut);
    for (const r of readResults(ps.results)) {
      if (!r.output || r.status !== "ok") continue;
      const pl = lines(readFileSync(r.output, "utf8")); const d = divergence(fl, pl);
      if (!near || d > near.at) near = { seed: r.seed, hash: r.hash, at: d, fail: fl[d] ?? "(end of output)", pass: pl[d] ?? "(end of output)", context: fl.slice(Math.max(0, d - 3), d) };
    }
  }
  const tests = rtTests(failOut); const sec = rtSection(failOut, tests[0]); // the first failing test's own block
  const frames = rtFrames(sec).map((f) => ({ ...f, file: hostPath(meta, f.file) }));
  const uf = userFrame(frames);
  const res = {
    ok: true, runtime: meta?.lang || true, seed, hash: r1.hash, status: r1.status, from: resolve(from), initrd: run.initrd,
    deterministic: rec ? rec.hash === r1.hash : null, recordedHash: rec?.hash ?? null,
    tests, signature: rtSignature(sec) || rtSignature(failOut), frame: uf ? { file: uf.file, line: uf.line, func: uf.func, code: uf.code } : null, frames,
    chaos0: r0 ? { status: r0.status, hash: r0.hash } : null,
    nearestPassing: near, hints: concurrencyHints(failOut), params: p,
    replay: replayCommand(run.initrd, seed, p, run.args || [], r1.hash).replace(/ --$/, ""),
    out,
  };
  res.text = rtExplainText(res);
  writeFileSync(join(out, "explain.json"), JSON.stringify(res, null, 1));
  return res;
}

export function rtExplainText(r) {
  const L = [`exhumo explain (${r.runtime}): seed ${r.seed} ${r.status}, hash ${r.hash}${r.deterministic === true ? " (same as in the hunt: deterministic)" : r.deterministic === false ? ` (the hunt recorded ${r.recordedHash}: NOT the same run)` : ""}`];
  if (r.tests.length) L.push(`failing: ${r.tests.slice(0, 5).join(", ")}`);
  if (r.signature) L.push(`failure: ${r.signature}`);
  if (r.frame) L.push(`where: ${r.frame.file}:${r.frame.line}${r.frame.func ? ` in ${r.frame.func}` : ""}${r.frame.code ? `: ${r.frame.code}` : ""}`);
  if (r.frames.length > 1) { L.push(`stack (innermost last; > = project code):`); for (const f of r.frames.slice(-10)) L.push(`  ${f.lib ? " " : ">"} ${f.file}:${f.line}${f.func ? ` in ${f.func}` : ""}${f.code ? `: ${f.code}` : ""}`); }
  if (r.chaos0) L.push(`same seed without preemption pressure (chaos 0): ${r.chaos0.status === "ok" ? "passes: the failure needs the extra preemptions/clock jumps of this seed (a schedule-dependent race or timing assumption)" : "fails too: the failure does not depend on the extra preemptions (an ordering the default schedule already produces, or a plain bug)"}`);
  if (r.nearestPassing) {
    const n = r.nearestPassing;
    L.push(`nearest passing run: seed ${n.seed} (hash ${n.hash}) agrees with the failing run for ${n.at} output lines, then:`, `  failing: ${n.fail}`, `  passing: ${n.pass}`);
  }
  if (r.hints.length) { L.push(`concurrency evidence in the output:`); for (const h of r.hints) L.push(`  ${h}`); }
  L.push(`replay: ${r.replay}`);
  return L.join("\n");
}
