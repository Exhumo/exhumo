// families.mjs: CRASH FAMILY REPORT (engine3, part B).
//
//   node families.mjs <buggy initrd> <fixed initrd> <runs.jsonl[,more.jsonl]> -- <prog args...>
//
// Clusters every failing run of the buggy build by its failure signature (panic message + function-name stack of the
// panicking goroutine, file:line and arguments dropped; Go test failures by test name + normalised message). For each
// family it keeps the cheapest run as the representative recipe (seed + clock profile + fork path), replays it REPLAYS
// times (default 3) and checks the hash, then runs the fixed build with the same profile and fork tree for FIXN seeds
// and checks that the family (and any failure) is gone. Writes a Markdown report (MD=<file>) and JSON (JSONOUT=<file>).
// The fixed build gets its own prefix snapshot (same trigger), so the comparison is like for like.
import { readFileSync, writeFileSync } from "node:fs";
import { Guest, prof, profKey } from "./core3.mjs";
const env = process.env;
const argv = process.argv.slice(2), dd = argv.indexOf("--");
const [buggy, fixed, files] = argv.slice(0, dd); const args = argv.slice(dd + 1);
const REPLAYS = +(env.REPLAYS || 3), FIXN = +(env.FIXN || 20), FIXSEED = +(env.FIXSEED || 5001);
const say = (...a) => console.error("[fam]", ...a);
const runs = files.split(",").flatMap((f) => readFileSync(f, "utf8").split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l))).filter((r) => r.path && r.status && r.status !== "BUDGET" && !/^(TOUT|BUDGET) round/.test(r.sig || "") && !(r.status === "TOUT" && r.cpu > 5));
const fams = new Map();
for (const r of runs) {
  const k = r.exact ? "EXACT: " + r.sig : r.sig;
  const f = fams.get(k) ?? { sig: r.sig, exact: !!r.exact, n: 0, runs: [], profiles: new Set() };
  f.n++; f.runs.push(r); f.profiles.add(profKey(prof(r.path[r.path.length - 1].prof))); fams.set(k, f);
}
const total = runs.length;
say(`${total} runs, ${fams.size} outcome families (${[...fams.values()].filter((f) => f.sig !== "ok").length} failure families)`);
const gB = new Guest({ initrd: buggy, args, mem: +(env.MEM || 256) });
const gF = new Guest({ initrd: fixed, args, mem: +(env.MEM || 256) });
const report = [];
for (const [k, f] of [...fams].sort((a, b) => b[1].n - a[1].n)) {
  if (f.sig === "ok") { report.push({ family: "ok", n: f.n }); continue; }
  const rep = f.runs.slice().sort((a, b) => a.cpu - b.cpu)[0];
  const path = rep.path;
  const hs = [];
  for (let i = 0; i < REPLAYS; i++) { gB.clear(); const x = await gB.runPath(path); hs.push(x.hash); }
  const replayOk = hs.every((h) => h === rep.hash);
  say(`family "${k.slice(0, 90)}" (${f.n} runs): representative seed path ${JSON.stringify(path.map((L) => L.seed))} hash ${rep.hash} -> replays ${hs.join(" ")} ${replayOk ? "OK" : "MISMATCH"}`);
  // fixed build, same profile + same fork tree (its own prefix), FIXN fresh seeds
  gF.clear(); let nf = 0, same = 0; const fsig = new Map();
  const leaf = path[path.length - 1];
  for (let s = FIXSEED; s < FIXSEED + FIXN; s++) {
    const x = await gF.runPath([...path.slice(0, -1), { ...leaf, seed: s }]);
    if (x.status !== "ok") { nf++; fsig.set(x.sig, (fsig.get(x.sig) || 0) + 1); }
    if (x.sig === f.sig) same++;
  }
  say(`   fixed build, same profile/tree, ${FIXN} seeds: ${same} with this signature, ${nf} failures of any kind ${nf ? JSON.stringify([...fsig]) : ""}`);
  report.push({ family: k, sig: f.sig, exact: f.exact, n: f.n, share: f.n / total, profiles: f.profiles.size, rep: { path, hash: rep.hash, cpu: rep.cpu, status: rep.status }, replays: hs, replayOk, fixed: { n: FIXN, same, fail: nf, sigs: [...fsig] } });
}
if (env.JSONOUT) writeFileSync(env.JSONOUT, JSON.stringify({ buggy, fixed, args, total, families: report }, null, 1));
const md = [`# Crash family report`, ``, `buggy: \`${buggy}\`  fixed: \`${fixed}\`  args: \`${args.join(" ")}\`  runs clustered: ${total}`, ``,
  `| # | family (panic message < function-name stack) | runs | share | profiles | replayable recipe (leaf seed, profile, fork path) | replay x${REPLAYS} | fixed build (same profile/tree) |`, `|---|---|---|---|---|---|---|---|`];
let i = 0;
for (const r of report) {
  if (r.family === "ok") { md.push(`| - | no failure | ${r.n} | ${(100 * r.n / total).toFixed(1)}% | | | | |`); continue; }
  i++;
  const leaf = r.rep.path[r.rep.path.length - 1]; const p = prof(leaf.prof);
  const tree = r.rep.path.slice(0, -1).map((L) => `${L.nominal ? "nominal" : "seed " + L.seed}${L.inherit ? "(inherit)" : ""} @${(L.at || "").slice(0, 40)}`).join(" > ") || "boot";
  md.push(`| ${i} | ${r.exact ? "**EXACT reported stack** " : ""}\`${r.sig.slice(0, 160)}\` | ${r.n} | ${(100 * r.share).toFixed(1)}% | ${r.profiles} | seed ${leaf.seed}, \`${profKey(p)}\`, ${tree} -> hash ${r.rep.hash} | ${r.replayOk ? "same hash" : "MISMATCH"} | ${r.fixed.same}/${r.fixed.n} this family, ${r.fixed.fail}/${r.fixed.n} any failure |`);
}
const txt = md.join("\n") + "\n";
if (env.MD) writeFileSync(env.MD, txt);
console.log(txt);
process.exit(0);
