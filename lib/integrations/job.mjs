// Incident -> Crash Atlas lookup -> reproduction job -> result with a proof status.
//   planJob(incident, {atlas})  never runs anything: it returns the exact `exhumo` command and what it needs
//   runJob(job)                 runs that command (detached from nothing: a plain child process, --json, niced)
// Proof ladder (what the dashboard and every notification show):
//   pending -> reproduced (a seed replays the failure, same fingerprint every time)
//           -> explained  (explain located the preempted goroutine/line)
//           -> fixed-and-proven (verify-fix: the fix build passes every failing seed plus fresh ones; or the atlas
//              family's upstream fix was checked the same way)
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { atlasText } from "./incident.mjs";
import { CLI, PUBLIC_ATLAS, PRODUCT, loadAtlasModule, galleryRefs } from "./product.mjs";

export const LADDER = ["pending", "reproduced", "explained", "fixed-and-proven"];
const q = (s) => (/^[\w@%+=:,./^$-]+$/.test(String(s)) ? String(s) : `'${String(s).replace(/'/g, `'\\''`)}'`);
export const cmdline = (argv) => ["exhumo", ...argv].map(q).join(" ");

let atlasCache = null;
export async function atlas(dirs) {
  if (atlasCache && !dirs) return atlasCache;
  const { loadAtlas } = await loadAtlasModule();
  const a = loadAtlas(dirs || [PUBLIC_ATLAS]);
  if (!dirs) atlasCache = a;
  return a;
}

export async function lookup(inc, { atlasDirs } = {}) {
  const a = await atlas(atlasDirs);
  const r = a.lookup(atlasText(inc), { k: 3 });
  const top = r.matches[0];
  const fam = top && a.fams.find((f) => f.id === top.id);
  return { verdict: r.verdict, query: r.query, ms: r.ms,
    family: top && r.verdict === "known family" ? { id: top.id, title: top.title, score: top.score, status: top.status, issue: top.issue, library: top.library, replay: top.replay, fixCheck: top.fixCheck, explain: fam?.explain || null } : null,
    related: r.matches.filter((m) => m.score >= 0.4).slice(0, 3).map((m) => ({ id: m.id, title: m.title, score: m.score })) };
}

/** Rough engine cost, in seed-minutes (60 CPU-s of engine time), for the plan and the meter. Labelled "estimate". */
const EST = { replay: 0.6, perHuntSeed: 0.5, explain: 5, verify: 0.5 };

export async function planJob(inc, lk, { seeds = "1..24", store } = {}) {
  const base = { schema: "exhumo.job/1", id: `job-${inc.id.slice(4)}`, incident: inc.id, created: new Date().toISOString(), lookup: lk };
  if (lk.family?.replay) {
    const rp = lk.family.replay;
    const refs = await galleryRefs();
    const c = refs.cases.find((x) => x.buggy?.file === rp.image);
    const imgHere = c && [join(PRODUCT, "gallery", rp.image), join(PRODUCT, "examples", "real-bugs", "images", rp.image)].some(existsSync);
    const argv = c ? ["gallery", "replay", c.case, "--reps", "2"] : ["replay", rp.image, "--seed", String(rp.seed), "--clock", rp.clock, "--expect", rp.hash, "--reps", "2", "--", ...rp.args];
    return { ...base, kind: "replay-known", argv, command: cmdline(argv), runnable: !!(c && imgHere),
      needs: c && imgHere ? [] : [`image ${rp.image} (${rp.digest})`],
      why: `matches known family ${lk.family.id} (score ${lk.family.score}); replaying its published seed ${rp.seed} proves the stack is this bug, before any hunt`,
      estimate: { seedMinutes: EST.replay } };
  }
  if (inc.source.kind === "test-failure" && inc.test) {
    const t = inc.test;
    const pkg = t.pkg ? (inc.repo?.name && t.pkg.includes(inc.repo.name.split("/").pop()) ? `./${t.pkg.split(inc.repo.name.split("/").pop() + "/").slice(1).join("/") || "."}` : t.pkg) : "./...";
    const argv = ["flaky", "--seeds", seeds, "--", "go", "test", "-run", `^${t.name}$`, pkg];
    const n = +seeds.split("..")[1] || 24;
    return { ...base, kind: "flaky-hunt", argv, command: cmdline(argv), runnable: t.lang === "go" || /^Test/.test(t.name),
      needs: [`checkout of ${inc.repo?.name || "the repo"} at ${inc.repo?.commit?.slice(0, 12) || "the failing commit"}`, "Go toolchain"],
      why: lk.related.length ? `new failure; related families: ${lk.related.map((r) => r.id).join(", ")}` : "new failure: hunt the test's schedules",
      estimate: { seedMinutes: +(n * EST.perHuntSeed).toFixed(1) } };
  }
  if (inc.source.kind === "trace") {
    const argv = ["hunt", `<${inc.service?.name || "service"} initrd>`, "--seeds", "1..50", "--match", (inc.stack?.message || "").slice(0, 80), "--", "--workload", "traces.json"];
    return { ...base, kind: "trace-hunt", argv, command: cmdline(argv), runnable: false,
      needs: [`a guest image of ${inc.service?.name || "the service"} (exhumo build)`, "the trace export as the workload (root spans: arrival times and keys)"],
      why: "trace-guided search: replay the failing trace's request mix, rank seeds by how close their span shape is to the failing trace",
      estimate: { seedMinutes: 50 * EST.perHuntSeed } };
  }
  if (inc.source.kind === "alert") {
    const related = store ? store.related(inc, { hours: 6 }) : [];
    return { ...base, kind: "postmortem", argv: [], command: null, runnable: true, needs: [],
      why: "an alert carries no stack: collect the incidents of the same service in the 6 h before it and their proof status",
      related: related.map((r) => ({ id: r.incident.id, title: r.incident.title, status: r.status, family: r.lookup?.family?.id || null, occurred: r.incident.timestamps.occurred })),
      estimate: { seedMinutes: 0 } };
  }
  return { ...base, kind: "triage", argv: [], command: null, runnable: false,
    needs: ["a harness: a test or program that drives the code in the stack (exhumo build <pkg> --test)"],
    why: lk.related.length ? `new family, related to ${lk.related.map((r) => r.id).join(", ")}` : "new family: no known replay and no test to hunt",
    estimate: { seedMinutes: 0 } };
}

/** Proof status from what is known: a run result and/or the atlas family's own published evidence. */
export function proofOf(job, run) {
  const fam = job.lookup?.family;
  const p = { reproduced: null, explained: null, fixed: null };
  if (run?.reproduced) p.reproduced = run.reproduced;
  if (run?.explained || fam?.explain) p.explained = run?.explained || fam.explain;
  if (run?.fixed) p.fixed = run.fixed;
  else if (fam?.fixCheck && fam.fixCheck.failed === 0 && p.reproduced)
    p.fixed = { scope: "upstream", version: fam.library?.affected?.firstFixed, ref: fam.library?.fixRef, seeds: fam.fixCheck.seeds, failed: 0, digest: fam.fixCheck.digest,
      note: `fixed upstream in ${fam.library?.module} ${fam.library?.affected?.firstFixed}: the fixed build passed ${fam.fixCheck.seeds}/${fam.fixCheck.seeds} seeds` };
  const status = p.fixed ? "fixed-and-proven" : p.explained && p.reproduced ? "explained" : p.reproduced ? "reproduced" : "pending";
  return { status, ...p };
}

/** Run a planned job. Only commands that can run here run; the rest return status "planned" with what they need. */
export function runJob(job, { cwd = process.cwd(), timeoutMs = 15 * 60e3, node = process.execPath } = {}) {
  const t0 = Date.now();
  if (job.kind === "postmortem") return { schema: "exhumo.result/1", job: job.id, status: "done", finished: new Date().toISOString(), seedMinutes: 0, proof: proofOf(job, null), related: job.related };
  if (!job.runnable || !CLI) return { schema: "exhumo.result/1", job: job.id, status: "planned", needs: job.needs, command: job.command, proof: proofOf(job, null), seedMinutes: 0 };
  const r = spawnSync("nice", ["-n", "10", node, CLI, ...job.argv, "--json"], { cwd, encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 << 20 });
  let j = null; try { j = JSON.parse(r.stdout); } catch {}
  const secs = (Date.now() - t0) / 1000;
  if (!j) return { schema: "exhumo.result/1", job: job.id, status: "error", error: (r.stderr || r.error?.message || "no JSON").slice(-600), seconds: secs, proof: proofOf(job, null), seedMinutes: 0 };
  const run = {};
  if (job.kind === "replay-known") {
    const expect = j.expected || job.lookup.family.replay.hash;
    if (j.hash && j.hash === expect) run.reproduced = { seed: j.seed ?? job.lookup.family.replay.seed, hash: j.hash, expected: expect, reps: j.reps, identical: j.repsIdentical !== false, status: j.status, signature: j.sig || job.lookup.family.title, command: job.command, engineCommand: j.command };
  }
  if (job.kind === "flaky-hunt") {
    const f = (j.flaky || [])[0];
    if (f) run.reproduced = { seed: f.failSeeds?.[0], failSeeds: f.failSeeds, runs: f.runs, hash: f.hash, command: f.replayCmd };
  }
  return { schema: "exhumo.result/1", job: job.id, status: run.reproduced ? "reproduced" : "not-reproduced", exitCode: r.status, seconds: +secs.toFixed(1),
    seedMinutes: +(Math.max(secs, 1) / 60).toFixed(2), finished: new Date().toISOString(), proof: proofOf(job, run), raw: { exitCode: j.exitCode, hash: j.hash, status: j.status, sig: j.sig } };
}
