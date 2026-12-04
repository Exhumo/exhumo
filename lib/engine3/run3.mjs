// run3.mjs: run seeds of one image under one profile with engine3, optionally forked.
//   node run3.mjs <initrd> <first> <count> -- <args>
// env: PROF='{"nsi":4,"nspread":1,...}' or PROFILE=explore|faithful, AT=<trigger for the common prefix> (prefix runs
//      with PREPROF, default explore nominal), ORACLE=<file> (function-name oracle), OUT=<jsonl>, REPS=1
import { appendFileSync } from "node:fs";
import { Guest, prof, fnOracle, profKey } from "./core3.mjs";
const env = process.env;
const argv = process.argv.slice(2), dd = argv.indexOf("--");
const [initrd, first = "1", count = "1"] = argv.slice(0, dd); const args = argv.slice(dd + 1);
const P = env.PROF ? prof(JSON.parse(env.PROF)) : prof(env.PROFILE || "explore");
const PRE = env.PREPROF ? prof(JSON.parse(env.PREPROF)) : prof("explore");
const orc = env.ORACLE ? fnOracle(env.ORACLE) : null;
const g = new Guest({ initrd, args, mem: +(env.MEM || 256) });
const head = env.AT ? [{ seed: 0, prof: PRE, nominal: true, at: env.AT }] : [];
let n = 0, nf = 0, nm = 0, cpu = 0;
for (let s = +first; s < +first + +count; s++) for (let k = 0; k < +(env.REPS || 1); k++) {
  const r = await g.runPath([...head, { seed: s, prof: P }]);
  const m = orc ? orc(r.full) : undefined; n++; if (r.status !== "ok") nf++; if (m) nm++; cpu += r.cpu;
  const o = { seed: s, rep: k, path: r.path, status: r.status, hash: r.hash, match: m, cpu: +r.cpu.toFixed(3), vms: r.vms, nsi: +r.nsi.toFixed(3), sig: r.sig };
  console.log(JSON.stringify(o)); if (env.OUT) appendFileSync(env.OUT, JSON.stringify({ ...o, prof: profKey(P), at: env.AT || null }) + "\n");
  if (env.VERBOSE) console.log(r.full);
}
console.error(`[run3] ${profKey(P)} at=${env.AT || "-"}: ${n} runs, ${nf} FAIL, ${orc ? nm + " MATCH, " : ""}cpu ${cpu.toFixed(2)} s (${(cpu / n).toFixed(3)}/run)`);
process.exit(0);
