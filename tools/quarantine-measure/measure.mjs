// measure.mjs: capture rate of the quarantine lane vs budget, from measured per-seed outcomes.
//   CI flakes ($QM_FLAKES = the study's evidence/runs): the 13 real CI flakes of the pre-registered study; per-seed results on the default
//     schedule only (exhumo-clock-1, chaos 0.05), 100 seeds (600 for k8s #144471); 2 never ran under the tool.
//     A capture = a seed failing with the issue's symptom (the study's "found"): the failing seeds of the 3 hits.
//   D-scale conc harnesses ($QM_SWEEP): 3 schedules x 100 seeds each (sweep.mjs, this machine);
//     a capture = a seed matching the bug's oracle regex (hunt --match).
// Uses the lane's own allocator (lib/quarantine-sim.mjs). Prints markdown tables.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
const { simulate, bigHunt, pMiss } = await import(new URL("../../lib/quarantine-sim.mjs", import.meta.url).href);

const rows = (f) => readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((r) => r && !r.rep);

// ---- CI flakes
const CI = {}; const ciMeta = {};
const R = process.env.QM_FLAKES; if (!R || !existsSync(R)) { console.error("set QM_FLAKES to the study's evidence/runs directory"); process.exit(2); }
for (const id of readdirSync(R)) {
  if (/-fix$/.test(id)) continue;
  const sf = existsSync(join(R, id)) ? readdirSync(join(R, id)).find((f) => /(^|-)summary\.json$/.test(f)) : null; if (!sf) continue;
  const s = join(R, id, sf);
  const sum = JSON.parse(readFileSync(s, "utf8"));
  const seen = new Map();
  const hd = join(R, id, "hunt");
  if (existsSync(hd)) for (const ch of readdirSync(hd)) { const f = join(hd, ch, "results.jsonl"); if (existsSync(f)) for (const r of rows(f)) seen.set(r.seed, r); }
  const seeds = [...seen.keys()].sort((a, b) => a - b);
  ciMeta[id] = { seeds: seeds.length, fails: sum.fails.length };
  if (!seeds.length) continue;
  CI[id] = { default: { seeds, fail: new Set(sum.fails.filter((x) => seen.has(x))) } };
}
const CI_UNRUN = ["etcd-22793", "etcd-21980"]; // in the 13, never hunted (guest memory); geth-33456 is the 14th row, also not run

// ---- D-scale harnesses
const M = process.env.QM_SWEEP || ""; const H = {}; const hMeta = {};
const MAP = { clock1: "default", explore: "explore", "explore-pp": "explore-pp" };
if (existsSync(M)) for (const id of readdirSync(M)) {
  const d = join(M, id); if (!existsSync(join(d, "done"))) continue;
  if (readFileSync(join(d, "done"), "utf8") !== "ok") { hMeta[id] = { build: "fail" }; continue; }
  H[id] = {}; hMeta[id] = {};
  for (const [c, s] of Object.entries(MAP)) {
    const f = join(d, `${c}.results.jsonl`); if (!existsSync(f)) continue;
    const rs = rows(f); const seeds = rs.map((r) => r.seed).sort((a, b) => a - b);
    H[id][s] = { seeds, fail: new Set(rs.filter((r) => r.match).map((r) => r.seed)), anyFail: rs.filter((r) => r.status !== "ok").length };
    hMeta[id][s] = `${H[id][s].fail.size}/${seeds.length}`;
  }
}

const pct = (x) => `${(100 * x).toFixed(0)}%`;
const f1 = (x) => x.toFixed(1);
function table(name, mats, nTotal, { perDays = [5, 10, 25, 50], days = [1, 3, 7, 14, 30], schedules = null } = {}) {
  const ids = Object.keys(mats);
  const L = [`\n### ${name}: n = ${nTotal} (${ids.length} with seed data)`, "", `Expected tests caught (exact over seed orders) / ${nTotal}, and [observed with the lane's seed order 1, 2, 3, ...]. Budget = seeds per day for each test.`, "",
    `| seeds/day/test | ${days.map((d) => `${d} day${d > 1 ? "s" : ""}`).join(" | ")} |`, `|---|${days.map(() => "---").join("|")}|`];
  for (const b of perDays) {
    const cells = days.map((N) => {
      let E = 0, O = 0, capped = false;
      for (const id of ids) { const s = simulate({ [id]: mats[id] }, { perDay: b, days: N, schedules, keepHunting: true }); const t = simulate({ [id]: mats[id] }, { perDay: b, days: N, schedules }); E += s.pCatch[id]; O += t.caughtDay[id] != null ? 1 : 0; if (s.capped || s.seeds < b * N * (schedules ? 1 : 1) - 1e-9) capped = true; }
      return `${f1(E)} (${pct(E / nTotal)}) [${O}]${capped ? "*" : ""}`;
    });
    L.push(`| ${b} | ${cells.join(" | ")} |`);
  }
  return L.join("\n");
}
function versus(name, mats, nTotal, totals = [50, 100, 200, 300]) {
  const ids = Object.keys(mats);
  const L = [`\n### ${name}: same total budget T per test, one big hunt vs the lane (rotation, spread over days)`, "", "| T | big hunt, default | big hunt, best schedule (hindsight) | lane, 3 schedules rotating, T/10 a day for 10 days | lane, default only, T/10 a day |", "|---|---|---|---|---|"];
  for (const T of totals) {
    let bd = 0, bb = 0, lr = 0, ld = 0;
    for (const id of ids) {
      bd += bigHunt({ [id]: mats[id] }, { total: T, schedule: "default" })[id].p;
      bb += Math.max(...Object.keys(mats[id]).map((s) => bigHunt({ [id]: mats[id] }, { total: T, schedule: s })[id].p));
      lr += simulate({ [id]: mats[id] }, { perDay: T / 10, days: 10, keepHunting: true }).pCatch[id];
      ld += simulate({ [id]: mats[id] }, { perDay: T / 10, days: 10, schedules: ["default"], keepHunting: true }).pCatch[id];
    }
    L.push(`| ${T} | ${f1(bd)} (${pct(bd / nTotal)}) | ${f1(bb)} (${pct(bb / nTotal)}) | ${f1(lr)} (${pct(lr / nTotal)}) | ${f1(ld)} (${pct(ld / nTotal)}) |`);
  }
  return L.join("\n");
}

console.log("## Inputs\n");
console.log("CI flakes (default schedule; failing seeds with the issue's symptom / seeds run):", Object.entries(ciMeta).map(([k, v]) => `${k} ${v.fails}/${v.seeds}`).join(", "), "; not run:", CI_UNRUN.join(", "));
console.log("\nD-scale conc harnesses (oracle matches / seeds, per schedule default | explore | explore-pp):");
for (const [k, v] of Object.entries(hMeta)) console.log(`- ${k}: ${v.build ? "BUILD FAIL" : `${v.default || "-"} | ${v.explore || "-"} | ${v["explore-pp"] || "-"}`}`);
console.log(table("Real CI flakes, default schedule only (no explore / --pp data exists for them)", CI, 13, { schedules: ["default"], perDays: [5, 10, 25, 50, 100] }));
console.log(versus("Real CI flakes", Object.fromEntries(Object.entries(CI).map(([k, v]) => [k, v])), 13, [100, 300, 600]));
const nH = Object.keys(hMeta).length;
console.log(table("D-scale conc harnesses, 3 schedules rotating", H, nH, {}));
console.log(table("D-scale conc harnesses, default schedule only", H, nH, { schedules: ["default"] }));
console.log(versus("D-scale conc harnesses", H, nH, [12, 30, 60, 150, 300]));
// per-rate view: the 1-in-500 claim
console.log("\n### Rare-flake arithmetic (exact): P(caught) for a per-seed rate r after T seeds, 1-(1-r)^T");
console.log("| r | T=100 (one hunt) | T=500 | T=1000 | T=1500 (Free: 150/day for 10 days, 1 test) | T=3000 |\n|---|---|---|---|---|---|");
for (const r of [0.01, 0.005, 0.002, 0.001]) console.log(`| 1/${Math.round(1 / r)} | ${[100, 500, 1000, 1500, 3000].map((T) => pct(1 - (1 - r) ** T)).join(" | ")} |`);
console.log("\n`*` = some budget ran past the measured seeds (100 per schedule; 600 for k8s #144471): those seeds count as not run, so the cell is a lower bound.");
