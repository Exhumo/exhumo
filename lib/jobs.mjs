// Async job store: every long operation runs as a detached `exhumo <cmd> --json` subprocess whose state lives on disk,
// so jobs survive the MCP server (agents restart servers) and status calls are cheap.
//   $EXHUMO_HOME/jobs/<id>/job.json     {id, kind, argv, cwd, pid, started}
//                         /result.json  the command's --json document (present => finished)
//                         /log.txt      progress (stderr)
//                         /run/         the command's output dir (results.jsonl, out/seed-N.txt, run.json, ...)
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, openSync, statSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "../bin/exhumo.mjs");
export const HOME = resolve(process.env.EXHUMO_HOME || join(homedir(), ".exhumo"));
const JOBS = join(HOME, "jobs");
const exits = new Map(); // jobs started by this process: id -> exit code

export function startJob(kind, argv, { cwd = process.cwd(), nice = 10 } = {}) {
  const id = `${kind}-${new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "")}-${randomBytes(3).toString("hex")}`;
  const dir = join(JOBS, id); mkdirSync(dir, { recursive: true });
  // the CLI prints its --json document on stdout: write it to result.json.tmp, rename at exit (atomic "done" marker)
  const out = openSync(join(dir, "result.json.tmp"), "w"), err = openSync(join(dir, "log.txt"), "w");
  const full = [kind, ...argv.pre, "--json", "-o", join(dir, "run"), ...(argv.rest?.length ? ["--", ...argv.rest] : [])];
  const ch = spawn(process.execPath, [CLI, ...full], { cwd, detached: true, stdio: ["ignore", out, err], env: { ...process.env } });
  ch.unref();
  ch.on("exit", (code) => { exits.set(id, code); finalize(dir); });
  const job = { id, kind, argv: full, cwd, pid: ch.pid, started: new Date().toISOString(), nice };
  writeFileSync(join(dir, "job.json"), JSON.stringify(job, null, 1));
  if (nice) import("node:os").then((os) => { try { os.setPriority(ch.pid, nice); } catch {} });
  return job;
}

function finalize(dir) {
  const tmp = join(dir, "result.json.tmp");
  if (existsSync(tmp) && !existsSync(join(dir, "result.json"))) { try { const t = readFileSync(tmp, "utf8"); if (t.trim()) writeFileSync(join(dir, "result.json"), t); } catch {} }
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function findResults(dir, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory() && e.name !== "out" && e.name !== "build") findResults(p, acc);
    else if (e.name === "results.jsonl" || e.name === "replay.jsonl") acc.push(p);
  }
  return acc;
}

export function progress(dir) {
  const files = findResults(join(dir, "run"));
  const per = files.map((f) => {
    const rs = readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const m = rs.filter((r) => r.match);
    return { file: f, runs: rs.length, fail: rs.filter((r) => r.status !== "ok").length, matched: m.length, firstMatchSeeds: m.map((r) => r.seed).slice(0, 10) };
  });
  return per;
}

// explain jobs: {phase, runs, budget, recorded_jumps, essential_jumps, fixed_jumps, studied, studied_total} (numbers and
// fixed phase names only), written by `exhumo explain --json` to run/progress.json after every run
export function explainProgress(dir) {
  try { return JSON.parse(readFileSync(join(dir, "run", "progress.json"), "utf8")); } catch { return { phase: "starting", runs: 0 }; }
}

export function jobStatus(id) {
  const dir = join(JOBS, id);
  if (!existsSync(join(dir, "job.json"))) return { job_id: id, state: "unknown", error: `no such job (jobs live in ${JOBS})` };
  const job = JSON.parse(readFileSync(join(dir, "job.json"), "utf8"));
  if (exits.has(id) || !alive(job.pid)) finalize(dir);
  const res = existsSync(join(dir, "result.json")) ? (() => { try { return JSON.parse(readFileSync(join(dir, "result.json"), "utf8")); } catch { return null; } })() : null;
  const running = !res && !exits.has(id) && alive(job.pid);
  const logTail = existsSync(join(dir, "log.txt")) ? readFileSync(join(dir, "log.txt"), "utf8").split("\n").slice(-8).join("\n") : "";
  const base = { job_id: id, kind: job.kind, started: job.started, elapsed_s: Math.round((Date.now() - Date.parse(job.started)) / 1000), dir, progress: job.kind === "explain" ? explainProgress(dir) : progress(dir) };
  if (res) return { ...base, state: "done", exit_code: res.exitCode, result: res };
  if (running) return { ...base, state: "running", log_tail: logTail, next_poll_s: 15 };
  return { ...base, state: "failed", exit_code: exits.get(id) ?? null, log_tail: logTail };
}

export function listJobs(limit = 20) {
  if (!existsSync(JOBS)) return [];
  return readdirSync(JOBS).filter((d) => existsSync(join(JOBS, d, "job.json"))).sort((a, b) => statSync(join(JOBS, b)).mtimeMs - statSync(join(JOBS, a)).mtimeMs).slice(0, limit)
    .map((id) => { const s = jobStatus(id); return { job_id: id, kind: s.kind, state: s.state, started: s.started }; });
}

export const jobDir = (id) => join(JOBS, id);

/** wait up to `seconds` for a job to finish; returns its status */
export async function waitJob(id, seconds) {
  const end = Date.now() + seconds * 1000;
  for (;;) { const s = jobStatus(id); if (s.state !== "running" || Date.now() >= end) return s; await new Promise((r) => setTimeout(r, 500)); }
}
