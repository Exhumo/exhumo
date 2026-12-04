// fixedsweep.mjs: run the FIXED build under every clock profile a search used (part B false-positive check).
//   node fixedsweep.mjs <fixed initrd> <search.jsonl> -- <prog args>
// env: K=<seeds per profile> (default: as many as the search ran on the buggy build, at least 2), EXTRA='<profKey>=N,...'
//      (more seeds for chosen profiles, e.g. the ones that hit the target), SEED0=9001, OUT=<jsonl>
import { readFileSync, appendFileSync, writeFileSync } from "node:fs";
import { Guest, prof, profKey } from "./core3.mjs";
const env = process.env;
const argv = process.argv.slice(2), dd = argv.indexOf("--");
const [fixed, file] = argv.slice(0, dd); const args = argv.slice(dd + 1);
const runs = readFileSync(file, "utf8").split("\n").filter((l) => l.startsWith('{"tag"')).map((l) => JSON.parse(l));
const arms = new Map(); for (const r of runs) { const a = arms.get(r.key) ?? { key: r.key, path: r.path, n: 0 }; a.n++; arms.set(r.key, a); }
const extra = Object.fromEntries((env.EXTRA || "").split(";").filter(Boolean).map((kv) => { const i = kv.lastIndexOf("="); return [kv.slice(0, i), +kv.slice(i + 1)]; }));
const OUT = env.OUT || "fixedsweep.jsonl"; writeFileSync(OUT, "");
const g = new Guest({ initrd: fixed, args, mem: +(env.MEM || 256) }); g.icMax = +(env.ICMAX || 4e8);
let seed = +(env.SEED0 || 9001), total = 0, fails = 0, budget = 0, cpu = 0; const bad = [];
for (const a of arms.values()) {
  const k = Math.max(+(env.K || 0) || a.n, 2) + (extra[a.key] || 0);
  const leaf = a.path[a.path.length - 1]; let af = 0;
  for (let i = 0; i < k; i++) {
    const r = await g.runPath([...a.path.slice(0, -1), { ...leaf, seed: seed++ }]);
    total++; cpu += r.cpu;
    if (r.status === "BUDGET") { budget++; continue; }
    if (r.status !== "ok") { fails++; af++; bad.push({ key: a.key, seed: seed - 1, sig: r.sig, hash: r.hash }); }
    appendFileSync(OUT, JSON.stringify({ key: a.key, seed: seed - 1, status: r.status, hash: r.hash, sig: r.sig, cpu: +r.cpu.toFixed(3) }) + "\n");
  }
  console.error(`[fixed] ${a.key}: ${af}/${k} failures`);
}
console.error(`[fixed] ${arms.size} profiles, ${total} runs (${budget} stopped at the instruction budget), ${fails} failures, cpu ${cpu.toFixed(1)} s ${bad.length ? JSON.stringify(bad) : ""}`);
appendFileSync(OUT, JSON.stringify({ end: 1, profiles: arms.size, total, fails, budget, cpu, bad }) + "\n");
process.exit(0);
