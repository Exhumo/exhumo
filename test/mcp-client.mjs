// Tiny scripted MCP client: spawns `exhumo mcp` over stdio and drives the agent flow
// hunt_start -> job_status (long-poll) -> replay(from_job, expect_hash) -> explain -> verify_fix.
//   node test/mcp-client.mjs <buggy initrd> <fixed initrd> [seeds] [args as JSON]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";

const [buggy, fixed, seeds = "1..4", argsJson = '["-test.timeout","120s"]'] = process.argv.slice(2);
const ARGS = JSON.parse(argsJson);
const cli = fileURLToPath(new URL("../bin/exhumo.mjs", import.meta.url));
const transport = new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], env: { ...process.env, EXHUMO_MCP_FORMAT: "json" }, stderr: "inherit" }); // JSON results (the agent format is checked by test/agent.mjs)
const client = new Client({ name: "exhumo-test", version: "0" });
await client.connect(transport);
const t0 = Date.now(); const el = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const call = async (name, args) => {
  const t = Date.now(); const r = await client.callTool({ name, arguments: args });
  const body = r.structuredContent ?? JSON.parse(r.content[0].text);
  if (r.isError) throw new Error(`${name}: ${r.content[0].text}`);
  console.log(`[${el()}] ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`); return body;
};
let failures = 0; const check = (c, msg) => { console.log(`  ${c ? "PASS" : "FAIL"} ${msg}`); if (!c) failures++; };

const { tools } = await client.listTools();
check(["hunt_start", "job_status", "replay", "verify_fix", "explain", "build", "atlas_lookup"].every((n) => tools.some((t) => t.name === n)), `tools: ${tools.map((t) => t.name).join(", ")}`);

const h = await call("hunt_start", { target: buggy, args: ARGS, seeds, chaos: 0.05, jump: 4, jobs: 1 });
check(h.job_id && h.state === "running", `hunt_start returned job ${h.job_id} immediately`);
let s;
for (let i = 0; i < 40; i++) { s = await call("job_status", { job_id: h.job_id, wait_seconds: 20 }); const p = s.progress?.[0]; console.log(`  state=${s.state} runs=${p?.runs ?? 0} matched=${p?.matched ?? 0}`); if (s.state !== "running") break; }
check(s.state === "done" && s.result.firstMatch, `hunt done, first match seed ${s.result?.firstMatch?.seed} hash ${s.result?.firstMatch?.hash}`);
const fm = s.result.firstMatch;

const r = await call("replay", { from_job: h.job_id, seed: fm.seed, expect_hash: fm.hash, wait_seconds: 120 });
check(r.hash === fm.hash && r.hashMatches === true, `replay seed ${fm.seed}: hash ${r.hash} (expected ${fm.hash})`);
check(typeof r.output === "string" && r.output.includes("KA_DONE"), `replay returned the guest output (${r.output?.length} chars)`);

const e = await call("explain", { job_id: h.job_id });
check(e.seed === fm.seed && e.failing_tests?.length, `explain evidence: tests ${e.failing_tests} frames ${e.stack_frames.length} assertion: ${e.assertion_lines[0]?.slice(0, 120)}`);

// explain minimize=true runs as a job: job_status must show progress while it runs (phase, runs/budget, essential
// jumps) both as a structured field and as lines in the job log
const em = await call("explain", { job_id: h.job_id, minimize: true });
check(!!em.explain_job, `explain minimize started job ${em.explain_job}`);
let es, seen = [];
for (let i = 0; i < 120; i++) {
  es = await call("job_status", { job_id: em.explain_job, wait_seconds: 5 });
  const p = es.progress; if (p && typeof p.runs === "number") seen.push(p);
  if (p) console.log(`  state=${es.state} phase=${p.phase} runs=${p.runs}/${p.budget} essential=${p.essential_jumps}`);
  if (es.state !== "running") break;
}
const running = seen.filter((p) => p.phase !== "done" && p.phase !== "starting");
check(running.length > 0 && running.some((p) => p.runs > 0 && p.budget > 0 && Number.isInteger(p.essential_jumps)), `explain job_status shows structured progress while running (${running.length} polls, phases ${[...new Set(running.map((p) => p.phase))].join(",")})`);
const logTxt = (await import("node:fs")).readFileSync(`${es.dir}/log.txt`, "utf8");
check(/progress: phase=\S+ runs=\d+\/\d+ essential_jumps=\d+/.test(logTxt) && /ddmin/.test(logTxt), `explain job log has progress lines (${logTxt.split("\n").filter((l) => l.startsWith("progress:")).length} lines)`);
check(es.state === "done" && es.progress?.phase === "done" && es.result?.ok && es.result.jumpsAfter >= 1, `explain job done: ${es.result?.jumpsBefore} -> ${es.result?.jumpsAfter} essential jumps in ${es.result?.runs} runs`);

const v = await call("verify_fix", { buggy, fixed, args: ARGS, from_job: h.job_id, others: 2, wait_seconds: 5 });
let vs = v;
if (!v.verdict) { check(!!v.job_id, `verify_fix returned job ${v.job_id} after wait_seconds (async fallback)`); for (let i = 0; i < 40; i++) { vs = await call("job_status", { job_id: v.job_id, wait_seconds: 20 }); if (vs.state !== "running") break; } vs = vs.result; }
check(vs?.verdict === "fixed", `verify_fix verdict ${vs?.verdict}: fixed build failed ${vs?.fixed?.failing?.length}/${vs?.fixed?.runs}`);

const l = await call("job_status", {});
check(l.jobs.length >= 3, `job list has ${l.jobs.length} jobs`);
await client.close();
console.log(failures ? `MCP TEST: ${failures} FAILURE(S)` : "MCP TEST: ALL PASS");
process.exit(failures ? 1 : 0);
