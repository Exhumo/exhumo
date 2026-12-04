// MCP tool certify_fix (registered by lib/mcp.mjs): runs `exhumo certify` as an async job and returns its report.
// Inputs are validated like verify_fix (lib/mcp-guard.mjs); the job writes certificate.json, summary.md, comment.md
// and badge.svg in its run directory. The report says PROVEN only for a certificate of level "fixed".
import { z } from "zod";
import { join } from "node:path";

export function registerCertTools({ register, G, HOME, startJob, waitJob, jobDir, base, schedule, schedArgs, oracleArgs, target, args, cwd, format, reply, agentReport, agentJobReport, VERSION, jobCtx }) {
  register("certify_fix", {
    title: "Certify a fix (Proven by Exhumo)",
    description: "Make a fix certificate anyone can re-check: runs the buggy build on `seeds` (or takes from_job's hunt), then the fixed build on the buggy-failing seeds plus fresh ones, and writes certificate.json (both image SHA-256, engine and wasm hash, clock config, every seed with its output hash, the Clopper-Pearson claim) with summary.md, comment.md (PR comment with badge) and badge.svg. VERDICT: PROVEN (level fixed: 0 fixed runs fail and the fixed failure-rate bound is below the buggy one), NOT PROVEN (passes, too few runs), NOT CERTIFIED (the fixed build still fails: the rate was only reduced, or not fixed). Cite a fix as proven only on PROVEN, quoting the certificate id and its check command (exhumo check-cert). Waits up to wait_seconds, then returns a job_id.",
    inputSchema: { buggy: target, fixed: target, args, seeds: z.string().optional().describe("seeds of the buggy build (default 1..30)"), from_job: z.string().optional().describe("hunt job of the buggy build to reuse"),
      fresh: z.number().int().min(0).max(5000).optional().describe("fresh seeds on the fixed build (default: enough to beat the buggy rate, at least 20)"),
      oracle_patterns: z.array(z.string()).optional().describe("the failure is these substrings in order (default: any failing run)"), match: z.string().optional(),
      repo_url: z.string().optional(), buggy_commit: z.string().optional(), fixed_commit: z.string().optional(), confidence: z.enum(["0.95", "0.99", "0.999"]).optional().describe("0.99 / 0.999 need the team plan"),
      wait_seconds: z.number().min(0).max(240).default(20), cwd, format, ...schedule },
  }, async (a) => {
    const dir = base(a); a.buggy = G.target(a.buggy, "buggy", dir, HOME); a.fixed = G.target(a.fixed, "fixed", dir, HOME); G.guestArgs(a.args); G.schedule(a); G.seeds(a.seeds); G.jobId(a.from_job, "from_job"); G.patterns(a.oracle_patterns); G.regex(a.match);
    if (a.fresh !== undefined) G.num(a.fresh, "fresh", 0, 5000);
    const meta = [["repo-url", a.repo_url], ["buggy-commit", a.buggy_commit], ["fixed-commit", a.fixed_commit]].flatMap(([k, v]) => (v === undefined ? [] : [`--${k}`, G.str(v, k, { max: 300, allowSpace: false, allowDash: false })]));
    const pre = [a.buggy, a.fixed, ...schedArgs(a), ...(a.seeds ? ["--seeds", a.seeds] : []), ...(a.from_job ? ["--from", join(jobDir(a.from_job), "run")] : []), ...(a.fresh !== undefined ? ["--fresh", String(a.fresh)] : []),
      ...oracleArgs(a, join(HOME, "oracles")), ...meta, ...(a.confidence ? ["--confidence", a.confidence] : [])];
    const job = startJob("certify", { pre, rest: a.args }, { cwd: dir });
    const s = await waitJob(job.id, a.wait_seconds);
    if (s.state === "done") return reply(a, { job_id: job.id, ...s.result }, () => agentReport("certify", s.result, { ...jobCtx(job.id), version: VERSION }));
    return reply(a, { job_id: job.id, state: s.state, progress: s.progress, log_tail: s.log_tail, hint: "poll job_status(job_id, wait_seconds=25)" }, () => agentJobReport({ ...s, job_id: job.id, kind: "certify" }, { version: VERSION }));
  });
}
