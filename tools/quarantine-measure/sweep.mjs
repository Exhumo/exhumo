// sweep.mjs <outDir> <seedsPerConfig> <bugs.json:bugsDir>...
// Builds each "conc*" harness (buggy side only) and hunts seeds 1..K under the three D-scale configs
// (clock1 = exhumo-clock-1 chaos 0.05 jump 4; explore; explore + --pp). Keeps only results.jsonl + summary
// per (bug, config): the per-seed outcome matrix used by the quarantine-lane simulation.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, rmSync, cpSync, appendFileSync } from "node:fs";
import { join } from "node:path";
const NODE = process.execPath, EX = new URL("../../bin/exhumo.mjs", import.meta.url).pathname;
const [outDir, K, ...lists] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const log = (...a) => { const l = new Date().toISOString().slice(11, 19) + " " + a.join(" "); console.log(l); appendFileSync(join(outDir, "sweep.log"), l + "\n"); };
const cfgs = [
  { name: "clock1", args: ["--clock", "exhumo-clock-1", "--chaos", "0.05", "--jump", "4"] },
  { name: "explore", args: ["--clock", "explore"] },
  { name: "explore-pp", args: ["--clock", "explore", "--pp", "p=0.1,qmax=5000,jump=4"] },
];
for (const spec of lists) {
  const [bf, bd] = spec.split(":");
  for (const b of JSON.parse(readFileSync(bf, "utf8"))) {
    if (!/^conc/.test(b.kind)) continue;
    const W = join(outDir, b.id); if (existsSync(join(W, "done"))) continue;
    mkdirSync(W, { recursive: true }); rmSync(join(W, "src"), { recursive: true, force: true });
    cpSync(join(bd, b.id, "b"), join(W, "src"), { recursive: true });
    const t0 = Date.now();
    const r = spawnSync(NODE, [EX, "build", ".", "--test", "--no-fixtures", "-o", join(W, "img"), "--json"], { cwd: join(W, "src"), encoding: "utf8", timeout: 900e3 });
    const img = existsSync(join(W, "img")) ? readdirSync(join(W, "img")).find((f) => f.endsWith(".cpio.gz")) : null;
    if (!img) { log(b.id, "BUILD_FAIL", String(r.stderr || r.stdout).slice(-300).replace(/\n/g, " ")); writeFileSync(join(W, "done"), "build_fail"); continue; }
    log(b.id, "built", Math.round((Date.now() - t0) / 1000) + "s");
    for (const c of cfgs) {
      if (existsSync(join(W, c.name + ".summary.json"))) continue;   // kept from an earlier sweep of this bug
      const d = join(W, c.name); rmSync(d, { recursive: true, force: true });
      const t1 = Date.now();
      const h = spawnSync(NODE, [EX, "hunt", join(W, "img", img), "--seeds", "1.." + K, "-j", "2", "-o", d, ...c.args, "--match", b.match, "--json", "--", ...b.args], { encoding: "utf8", timeout: 20 * 60e3, maxBuffer: 1 << 26 });
      let j = {}; try { j = JSON.parse(h.stdout); } catch { }
      writeFileSync(join(W, c.name + ".summary.json"), JSON.stringify({ id: b.id, config: c.name, args: c.args, match: b.match, completed: j.completed, matched: j.matched, fail: j.fail, matchSeeds: j.matchSeeds, failSeeds: j.failSeeds, bySignature: Object.fromEntries(Object.entries(j.bySignature || {}).map(([k, v]) => [k, v.length])), secs: (Date.now() - t1) / 1000, timedOut: !!h.error }));
      if (existsSync(join(d, "results.jsonl"))) cpSync(join(d, "results.jsonl"), join(W, c.name + ".results.jsonl"));
      rmSync(d, { recursive: true, force: true });
      log(b.id, c.name, `matched ${j.matched}/${j.completed} fail ${j.fail}`, Math.round((Date.now() - t1) / 1000) + "s", h.error ? "TIMEOUT" : "");
    }
    rmSync(join(W, "img"), { recursive: true, force: true }); rmSync(join(W, "src"), { recursive: true, force: true });
    writeFileSync(join(W, "done"), "ok");
  }
}
log("sweep done");
