// End-to-end test on examples/flaky-demo (a check-then-act race in a tiny connection registry; the "fixed" build tag
// holds the lock). Runs real guests: about 5 to 15 minutes on 2 CPUs. Needs Go.
//   nice -n 10 node test/e2e.mjs          env: SEEDS (default 1..12), JOBS (default 2), SKIP_EXPLAIN=1, SKIP_MCP=1
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync, readFileSync, cpSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { replayCommand } from "../lib/hunt.mjs";

const CLI = fileURLToPath(new URL("../bin/exhumo.mjs", import.meta.url));
const DEMO = fileURLToPath(new URL("../examples/flaky-demo", import.meta.url));
const W = fileURLToPath(new URL("./work/e2e", import.meta.url));
rmSync(W, { recursive: true, force: true }); mkdirSync(W, { recursive: true });
const SEEDS = process.env.SEEDS || "1..12", JOBS = process.env.JOBS || "2";
const ARGS = ["-test.timeout", "120s"];
let failures = 0; const t0 = Date.now();
const check = (c, msg) => { console.log(`${c ? "PASS" : "FAIL"} ${msg}`); if (!c) failures++; };
const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");
const exhumo = (...a) => {
  const t = Date.now(); const r = spawnSync(process.execPath, [CLI, ...a], { encoding: "utf8", maxBuffer: 64 << 20, env: { ...process.env, EXHUMO_HOME: join(W, "home") } });
  let j = null; try { j = JSON.parse(r.stdout); } catch {}
  console.log(`  $ exhumo ${a.join(" ").slice(0, 160)}  -> exit ${r.status} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
  if (r.status === 3 || (!j && a.includes("--json"))) console.log(r.stdout.slice(-2000), r.stderr.slice(-2000));
  return { code: r.status, j, out: r.stdout, err: r.stderr };
};

// 1. reproducible build: two copies of the module in different directories -> byte-identical initrds
cpSync(DEMO, join(W, "src-a/some/where/flaky-demo"), { recursive: true });
cpSync(DEMO, join(W, "src-b/flaky-demo"), { recursive: true });
const b = exhumo("build", "./registry", "--test", "--dir", join(W, "src-a/some/where/flaky-demo"), "-o", join(W, "build"), "--json");
const b2 = exhumo("build", "./registry", "--test", "--dir", join(W, "src-b/flaky-demo"), "-o", join(W, "build2"), "--json");
check(b.code === 0 && b2.code === 0 && sha(b.j.initrd) === sha(b2.j.initrd), `build: initrd identical from two source paths (sha256 ${b.j && sha(b.j.initrd).slice(0, 16)})`);
const fx = exhumo("build", "./registry", "--test", "--tags", "fixed", "--dir", join(W, "src-a/some/where/flaky-demo"), "-o", join(W, "build-fixed"), "--json");
check(fx.code === 0 && sha(fx.j.initrd) !== sha(b.j.initrd), "build --tags fixed gives a different (fixed) image");
const BUGGY = b.j.initrd, FIXED = fx.j.initrd;

// 2. hunt
const h = exhumo("hunt", BUGGY, "--seeds", SEEDS, "-j", JOBS, "-o", join(W, "hunt"), "--json", "--nice", "10", "--", ...ARGS);
const s = h.j;
check(h.code === 1 && s?.matched > 0 && s.byTest?.TestGetDialsOnce, `hunt ${SEEDS}: ${s?.runs} runs, failing seeds ${s?.failSeeds?.join(",")}, ${s?.cpuSeconds} cpu-s, ${s?.wallSeconds} s wall`);
check(!s?.byTest?.TestPut, "TestPut never fails");
check(s?.firstMatch?.replay?.startsWith("exhumo replay"), `hunt prints the first matching seed ${s?.firstMatch?.seed} and its replay command`);
const fs = s.failSeeds[0];
const hr = readFileSync(s.results, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.seed === fs);

// 3. replay: same hash, twice in one process, and once more in a fresh process
const r = exhumo("replay", BUGGY, "--seed", String(fs), "--expect", hr.hash, "--reps", "2", "-o", join(W, "replay"), "--json", "--", ...ARGS);
check(r.code === 1 && r.j?.hash === hr.hash && r.j.repsIdentical, `replay seed ${fs}: hash ${r.j?.hash} == hunt ${hr.hash}, identical in ${r.j?.reps} reps`);
check(r.j?.output?.includes("--- FAIL: TestGetDialsOnce") && /dialed 2 times/.test(r.j.output), "replay prints the full guest output with the test failure");
const r2 = exhumo("replay", "--from", join(W, "hunt"), "--seed", String(fs), "--expect", hr.hash, "-o", join(W, "replay2"), "--json");
check(r2.j?.hashMatches === true, "replay --from <hunt dir> reuses parameters and args");

// 4. oracle
writeFileSync(join(W, "pat.txt"), "--- FAIL: TestGetDialsOnce\ndialed 2 times, want 1\n");
const o = exhumo("hunt", BUGGY, "--seeds", `${fs},${fs + 1000}`, "-j", "1", "--oracle", join(W, "pat.txt"), "-o", join(W, "oracle"), "--json", "--", ...ARGS);
check(o.j?.oracle && o.j.matchSeeds.includes(fs), `oracle hunt: seeds ${o.j?.matchSeeds} matched the pattern file`);

// 5. verify-fix + negative control
const v = exhumo("verify-fix", BUGGY, FIXED, "--from", s.results, "--others", "6", "-j", JOBS, "-o", join(W, "verify"), "--json", "--", ...ARGS);
check(v.code === 0 && v.j?.verdict === "fixed", `verify-fix vs fixed: ${v.j?.verdict}, fixed failed ${v.j?.fixed?.failing?.length}/${v.j?.fixed?.runs}`);
const vn = exhumo("verify-fix", BUGGY, BUGGY, "--failing", s.failSeeds.slice(0, 2).join(","), "--others", "1", "-j", JOBS, "-o", join(W, "verify-neg"), "--json", "--", ...ARGS);
check(vn.code === 1 && vn.j?.verdict === "not-fixed", `verify-fix negative control (buggy vs buggy): ${vn.j?.verdict}`);

// 6. fork mode (snapshot at the test binary's first output) + replay from the hunt dir + rebuilt snapshot
const f = exhumo("hunt", BUGGY, "--seeds", "1..6", "-j", JOBS, "--at", "out:init: lo up", "-o", join(W, "fork"), "--json", "--", ...ARGS);
check(f.j?.params?.mode === "fork" && f.j.snapshot && f.j.runs === 6, `fork hunt --at: snapshot ${f.j?.snapshot}, ${f.j?.fail}/${f.j?.runs} failing, ${f.j?.cpuSeconds} cpu-s`);
const pick = f.j.firstMatch || { seed: 1, hash: readFileSync(f.j.results, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((x) => x.seed === 1).hash };
const fr = exhumo("replay", "--from", join(W, "fork"), "--seed", String(pick.seed), "--expect", pick.hash, "-o", join(W, "fork-replay"), "--json");
check(fr.j?.hashMatches, `fork replay --from (reuses the snapshot file): seed ${pick.seed} hash ${fr.j?.hash}`);
const fr2 = exhumo("replay", BUGGY, "--seed", String(pick.seed), "--at", "out:init: lo up", "--expect", pick.hash, "-o", join(W, "fork-replay2"), "--json", "--", ...ARGS);
check(fr2.j?.hashMatches, `fork replay with a snapshot rebuilt from scratch: hash ${fr2.j?.hash}`);

// 7. explain: minimal jump set + located preemption, deterministic replay of the recorded jump list
if (!process.env.SKIP_EXPLAIN) {
  const e = exhumo("explain", "--from", join(W, "hunt"), "--seed", String(fs), "--patience", "20", "-o", join(W, "explain"), "--json");
  check(e.code === 0 && e.j?.ok && e.j.jumpsAfter >= 1 && e.j.jumpsAfter < e.j.jumpsBefore, `explain: ${e.j?.jumpsBefore} jumps -> ${e.j?.jumpsAfter} essential (${e.j?.runs} runs, ${e.j?.secs} s)`);
  check(/WHY seed \d+ fails/.test(e.j?.text || "") && existsSync(join(W, "explain", "report.json")), "explain writes explain.txt + report.json");
  check((e.j?.essential || []).some((x) => [...(x.frames || []), ...(x.failSide || []).map((y) => ({ fn: y.where }))].some((fr) => /registry/.test(fr.fn))), "explain symbolizes the guest state at an essential jump (code in package registry)");
  const rc = e.j?.rootCause;
  check(rc && (rc.uncertain ? rc.location === null && rc.candidates?.length > 0 : /^registry\/(registry|get_buggy)\.go$/.test(rc.location?.file || "")) && /\n  ROOT CAUSE: /.test(e.j?.text || "") && !/ROOT CAUSE: \S*_test\.go/.test(e.j?.text || ""),
    `explain: ROOT CAUSE ${rc?.location ? `${rc.location.file}:${rc.location.line}` : `uncertain (${(rc?.candidates || []).map((l) => `${l.file}:${l.line}`).join(", ")})`}, never the test file`);
} else console.log("SKIP explain");

// 7b. exhumo-park-1 (opt-in canonical park clock): a recording keeps snapshots at the park points and restoring any of
// them gives the uninterrupted run; runs are deterministic; exhumo-clock-1 runs are untouched by it.
{
  const PE = "1000"; // a park point every 1000 guest clock reads (the demo is short)
  const ph = exhumo("hunt", BUGGY, "--seeds", "1..4", "-j", JOBS, "--clock", "exhumo-park-1", "--park-every", PE, "-o", join(W, "park-hunt"), "--json", "--", ...ARGS);
  const prs = ph.j ? readFileSync(ph.j.results, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const run = ph.j ? JSON.parse(readFileSync(join(W, "park-hunt", "run.json"), "utf8")) : {};
  check(ph.j?.runs === 4 && prs.every((x) => x.clock === "exhumo-park-1" && x.park?.every === +PE && x.parks >= 1) && run.params?.park?.every === +PE && run.params.zeroFree === true && run.engine?.model === "exhumo-park-1",
    `park hunt: 4 runs on exhumo-park-1 (park every ${PE} reads: ${prs.map((x) => x.parks).join(",")} park points), clock and park parameters in run.json and every result`);
  const pk = prs.find((x) => x.status !== "ok") || prs[0];
  const pr = pk ? exhumo("replay", "--from", join(W, "park-hunt"), "--seed", String(pk.seed), "--expect", pk.hash, "--reps", "3", "-o", join(W, "park-replay"), "--json") : null;
  check(pr?.j?.hashMatches && pr.j.repsIdentical && pr.j.reps === 3 && pr.j.params?.park?.every === +PE, `park replay seed ${pk?.seed}: hash ${pr?.j?.hash} == hunt, identical in ${pr?.j?.reps} reps (determinism 3x)`);
  const rc = pk ? exhumo("record", "--from", join(W, "park-hunt"), "--seed", String(pk.seed), "--forks", "2", "--fork-points", "1", "--fork-check", "2", "-o", join(W, "park-rec", "rec.json"), "--json") : null;
  const R = rc?.j && existsSync(join(W, "park-rec", "rec.json")) ? JSON.parse(readFileSync(join(W, "park-rec", "rec.json"), "utf8")) : null;
  const rs = R?.parkCheck?.restores || [];
  check(rc?.code === 0 && rc.j.sameAsHunt && rc.j.sameAsPlain && rs.length >= 1 && rs.every((x) => x.same), `park record seed ${pk?.seed}: recording hash ${rc?.j?.hash} == hunt == unrecorded run; ${rs.filter((x) => x.same).length}/${rs.length} park points restore to it`);
  check(R && R.snaps.length === rs.length && R.parkCheck.forkChecks.length === 2 && R.parkCheck.forkChecks.every((x) => x.same) && existsSync(join(W, "park-rec", "rec.snaps", "park-1.gz")),
    `park record: forks from park point 1 == the same forks from boot (${R?.parkCheck?.forkChecks?.map((x) => x.snap).join(",")}), snapshots kept gzipped next to the recording`);
  // exhumo-clock-1 is untouched: its runs and results carry no park field, and the flaky-demo reference seed keeps its hash
  const c1 = readFileSync(s.results, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  check(c1.every((x) => x.clock === "exhumo-clock-1" && !("park" in x) && !("parks" in x)) && !("park" in JSON.parse(readFileSync(join(W, "hunt", "run.json"), "utf8")).params), "exhumo-clock-1 hunt: no park fields in results or run.json");
  const ref = c1.find((x) => x.seed === 2);
  if (ref) check(ref.hash === "6514aa287864", `exhumo-clock-1 flaky-demo seed 2 keeps its published hash (${ref.hash})`);
}

// 8. flaky on the module
const fl = exhumo("flaky", "--seeds", SEEDS, "-j", JOBS, "--dir", join(W, "src-b/flaky-demo"), "-o", join(W, "flaky"), "--json", "--", "go", "test", "./...");
check(fl.code === 1 && fl.j?.flaky?.some((t) => t.test === "TestGetDialsOnce") && !fl.j.flaky.some((t) => t.test === "TestPut"), `flaky: ${fl.j?.flaky?.map((t) => `${t.test} ${t.failSeeds.length}/${t.runs}`).join(", ")}`);
check(existsSync(join(W, "flaky", "summary.md")) && readFileSync(join(W, "flaky", "summary.md"), "utf8").includes("exhumo replay"), "flaky writes summary.md with replay commands");

// 8b. memory: one engine process, 6 seeds of a 512 MiB guest: RSS must stay flat (the unkernel leak fix + reap)
{
  const { spawn } = await import("node:child_process");
  const cfg = { initrd: BUGGY, args: ARGS, seeds: [1, 2, 3, 4, 5, 6], chaos: 0.05, jump: 4, mem: 512 };
  const ch = spawn(process.execPath, [fileURLToPath(new URL("../lib/engine.mjs", import.meta.url)), JSON.stringify(cfg)], { stdio: ["ignore", "pipe", "ignore"] });
  let out = "", rss = [];
  ch.stdout.on("data", (d) => { out += d; for (const l of String(d).split("\n")) if (l.includes('"seed"')) { try { rss.push(+readFileSync(`/proc/${ch.pid}/status`, "utf8").match(/VmRSS:\s+(\d+)/)[1] >> 10); } catch {} } });
  await new Promise((r) => ch.on("close", r));
  const grow = rss.length >= 6 ? rss[5] - rss[1] : NaN;
  check(rss.length >= 6 && grow < 120, `memory: RSS after seeds 1..6 of a 512 MiB guest ${rss.join(", ")} MB (growth seeds 2->6: ${grow} MB; unpatched unkernel grows ~50 MB/seed)`);
}

// 8c. memory with host-side timeouts: no kernel stays pinned after a timed-out seed (leak fix v2), RSS flat
{
  const m = spawnSync(process.execPath, [fileURLToPath(new URL("./rss.mjs", import.meta.url)), BUGGY], { encoding: "utf8" });
  console.log(m.stdout.split("\n").filter((l) => /^(PASS|FAIL)/.test(l)).map((l) => "  rss:" + l).join("\n"));
  check(m.status === 0, "memory with host-side timeouts (test/rss.mjs)");
}

// 8d. --clock explore: recorded in run.json and in every result, and replay --from reuses it
{
  const x = exhumo("hunt", BUGGY, "--seeds", "1..2", "-j", "1", "--clock", "explore", "-o", join(W, "explore"), "--json", "--", ...ARGS);
  const rs = x.j?.results ? readFileSync(x.j.results, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const run = existsSync(join(W, "explore", "run.json")) ? JSON.parse(readFileSync(join(W, "explore", "run.json"), "utf8")) : {};
  check(x.j?.clock === "explore" && run.clock === "explore" && run.params?.clock === "explore" && run.engine?.model === "exhumo-clock-2" && rs.length === 2 && rs.every((r) => r.clock === "explore"), `--clock explore recorded in summary, run.json (engine ${run.engine?.model}) and every result`);
  const xr = exhumo("replay", "--from", join(W, "explore"), "--seed", "1", "--expect", rs[0]?.hash || "-", "-o", join(W, "explore-replay"), "--json");
  check(xr.j?.hashMatches && xr.j.clock === "explore", `replay --from reuses the explore clock: hash ${xr.j?.hash}`);
  const xd = exhumo("replay", BUGGY, "--seed", "1", "-o", join(W, "explore-default"), "--json", "--", ...ARGS);
  check(xd.j?.clock === "exhumo-clock-1", "replay without --clock uses exhumo-clock-1");
}

// 8e. 0.4.0 product gaps (test/fixtures/pkgfx): package fixtures + cwd, guest memory auto-size, precision
// preemption, explain without llvm (bundled Go symbolizer)
{
  const PFX = fileURLToPath(new URL("./fixtures/pkgfx", import.meta.url));
  cpSync(PFX, join(W, "fx-a/deep/pkgfx"), { recursive: true }); cpSync(PFX, join(W, "fx-b/pkgfx"), { recursive: true });
  const fa = exhumo("build", "./pkg", "--test", "--dir", join(W, "fx-a/deep/pkgfx"), "-o", join(W, "fx-build-a"), "--json");
  const fb = exhumo("build", "./pkg", "--test", "--dir", join(W, "fx-b/pkgfx"), "-o", join(W, "fx-build-b"), "--json");
  check(fa.j?.fixtures?.cwd === "/src/pkg" && fa.j.fixtures.files === 2 && fb.j?.initrd && sha(fa.j.initrd) === sha(fb.j.initrd), `fixtures: ${fa.j?.fixtures?.files} files shipped to ${fa.j?.fixtures?.cwd}, image identical from two source paths`);
  const fr = exhumo("replay", fa.j?.initrd || "-", "--seed", "1", "--reps", "2", "-o", join(W, "fx-replay"), "--json", "--", "-test.v", "-test.timeout", "60s");
  check(fr.j?.status === "ok" && fr.j.repsIdentical && /cwd=\/src\/pkg hello="hello\\n" rules="rule: 1\\n"/.test(fr.j.output || ""), `fixtures: the test runs in /src/pkg and reads testdata/ and rules.yaml (status ${fr.j?.status})`);
  const fn = exhumo("build", "./pkg", "--test", "--no-fixtures", "--dir", join(W, "fx-a/deep/pkgfx"), "-o", join(W, "fx-build-n"), "--json");
  const fnr = exhumo("replay", fn.j?.initrd || "-", "--seed", "1", "-o", join(W, "fx-replay-n"), "--json", "--", "-test.timeout", "60s");
  check(!fn.j?.fixtures && fnr.j?.status === "FAIL" && /cwd \/: open testdata/.test(fnr.j?.output || ""), "--no-fixtures: cwd / and no files (the fixture test fails as before 0.4.0)");
  const ff = exhumo("flaky", "--seeds", "1..2", "-j", JOBS, "--dir", join(W, "fx-b/pkgfx"), "-o", join(W, "fx-flaky"), "--json", "--", "go", "test", "./pkg");
  check(ff.code === 0 && ff.j?.packages?.[0]?.fixtures?.cwd === "/src/pkg" && ff.j.packages[0].mem === 256, `flaky ships fixtures too: ${ff.j?.packages?.[0]?.runs} runs, no failure`);

  // guest memory: 300 MiB test -> out of memory at 256, the hunt starts again at 512 and records it
  const mb = exhumo("build", "./mem", "--test", "--dir", join(W, "fx-b/pkgfx"), "-o", join(W, "mem-build"), "--json");
  const mh = exhumo("hunt", mb.j?.initrd || "-", "--seeds", "1..3", "-j", JOBS, "-o", join(W, "mem-hunt"), "--json", "--", "-test.timeout", "60s");
  const mrs = mh.j?.results ? readFileSync(mh.j.results, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  check(mh.code === 0 && mh.j.memAuto?.mem === 512 && mh.j.memAuto.tried.join(",") === "256,512" && mh.j.params.mem === 512 && mrs.length === 3 && mrs.every((r) => r.mem === 512 && r.status === "ok"), `memory auto-size: tried ${mh.j?.memAuto?.tried}, chose ${mh.j?.memAuto?.mem} MiB (${mh.j?.memAuto?.why}), every record carries mem`);
  const mr = exhumo("replay", "--from", join(W, "mem-hunt"), "--seed", "2", "--expect", mrs.find((r) => r.seed === 2)?.hash || "-", "-o", join(W, "mem-replay"), "--json");
  check(mr.j?.hashMatches && mr.j.params.mem === 512, "replay --from reuses the chosen guest memory");
  const mx = exhumo("hunt", mb.j?.initrd || "-", "--seeds", "1..2", "--mem", "256", "-j", JOBS, "-o", join(W, "mem-hunt-256"), "--json", "--", "-test.timeout", "60s");
  check(mx.code === 1 && !mx.j.memAuto && mx.j.warnings.some((w) => /--mem 512/.test(w)), "explicit --mem 256: no auto-size, a --mem hint in the warnings");

  // precision preemption: recorded, replay-identical 3x, refused on exhumo-clock-1 and by explain
  const pb = exhumo("build", "./pp", "--test", "--dir", join(W, "fx-b/pkgfx"), "-o", join(W, "pp-build"), "--json");
  const PPA = ["--clock", "exhumo-park-1", "--pp", "p=0.1,qmax=5000,jump=4"];
  const ph = exhumo("hunt", pb.j?.initrd || "-", "--seeds", "1..6", "-j", JOBS, ...PPA, "-o", join(W, "pp-hunt"), "--json", "--", "-test.timeout", "60s");
  const prs = ph.j?.results ? readFileSync(ph.j.results, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const run = existsSync(join(W, "pp-hunt", "run.json")) ? JSON.parse(readFileSync(join(W, "pp-hunt", "run.json"), "utf8")) : {};
  check(prs.length === 6 && prs.every((r) => r.ppParams?.qmax === 5000 && r.pp?.fired > 0) && run.params?.pp?.p === 0.1 && run.engine?.pp?.jump === 4 && /--pp p=0\.1,qmax=5000,jump=4/.test(ph.j?.firstMatch?.replay || replayCommand("x", 1, run.params || {}, [])),
    `--pp recorded in run.json, the engine header and every result (fired ${prs.map((r) => r.pp?.fired).join(",")}), and in the replay command`);
  const pk = prs.find((r) => r.status !== "ok") || prs[0];
  const pr = pk ? exhumo("replay", "--from", join(W, "pp-hunt"), "--seed", String(pk.seed), "--expect", pk.hash, "--reps", "3", "-o", join(W, "pp-replay"), "--json") : null;
  check(pr?.j?.hashMatches && pr.j.repsIdentical && pr.j.reps === 3, `--pp replay seed ${pk?.seed} (${pk?.status}): hash ${pr?.j?.hash} identical 3/3`);
  const p0 = exhumo("hunt", pb.j?.initrd || "-", "--seeds", "1..6", "-j", JOBS, "--clock", "exhumo-park-1", "-o", join(W, "pp-hunt-off"), "--json", "--", "-test.timeout", "60s");
  const p0r = p0.j?.results ? readFileSync(p0.j.results, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  check(p0r.length === 6 && p0r.every((r) => !("pp" in r) && !("ppParams" in r)) && p0r.some((r) => r.hash !== prs.find((x) => x.seed === r.seed)?.hash), `without --pp: no pp fields, other schedules (failing ${p0.j?.fail}/6 vs ${ph.j?.fail}/6 with --pp)`);
  const pe = exhumo("hunt", pb.j?.initrd || "-", "--seeds", "1", "--pp", "p=0.1", "-o", join(W, "pp-bad"), "--json", "--", "-test.timeout", "60s");
  const px = exhumo("explain", "--from", join(W, "pp-hunt"), "--seed", String(pk?.seed ?? 1), "-o", join(W, "pp-explain"), "--json");
  check(pe.code !== 0 && /--pp needs --clock/.test(pe.out + pe.err) && px.code !== 0 && /does not support --pp/.test(px.out + px.err), "--pp is refused on exhumo-clock-1, and explain refuses --pp seeds");

  // deterministic SMP (--smp): recorded (run.json, header, every result, replay command), replay-identical 3x across
  // processes, inherited by replay --from and verify-fix --from, refused with another clock and by explain
  const SA = ["--smp", "2"];
  const sh = exhumo("hunt", BUGGY, "--seeds", "1..8", "-j", JOBS, ...SA, "-o", join(W, "smp-hunt"), "--json", "--", ...ARGS);
  const srs = sh.j?.results ? readFileSync(sh.j.results, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const srun = existsSync(join(W, "smp-hunt", "run.json")) ? JSON.parse(readFileSync(join(W, "smp-hunt", "run.json"), "utf8")) : {};
  check(srs.length === 8 && srs.every((r) => r.clock === "exhumo-smp-1" && r.smpParams?.cpus === 2 && r.smpStats?.switches > 0) && srun.params?.smp?.cpus === 2 && srun.engine?.smp?.qmax === 20000 && srun.engine?.model === "exhumo-smp-1" && /^[0-9a-f]{12}$/.test(srun.engine?.smpKernel || "")
    && / --smp 2 /.test(replayCommand("x", 1, srun.params || {}, [])), `--smp recorded in run.json, the engine header and every result (failing ${sh.j?.fail}/8, switches ${srs.map((r) => r.smpStats?.switches).join(",")})`);
  const sk = srs.find((r) => r.status !== "ok") || srs[0];
  const sr = sk ? exhumo("replay", "--from", join(W, "smp-hunt"), "--seed", String(sk.seed), "--expect", sk.hash, "--reps", "3", "-o", join(W, "smp-replay"), "--json") : null;
  const sr2 = sk ? exhumo("replay", BUGGY, "--seed", String(sk.seed), ...SA, "--expect", sk.hash, "-o", join(W, "smp-replay2"), "--json", "--", ...ARGS) : null;
  check(sr?.j?.hashMatches && sr.j.repsIdentical && sr.j.reps === 3 && sr.j.params?.smp?.cpus === 2 && sr2?.j?.hashMatches, `--smp replay seed ${sk?.seed} (${sk?.status}): hash ${sr?.j?.hash} identical 3/3 (--from) and with --smp 2 given by hand`);
  const sv = exhumo("verify-fix", BUGGY, FIXED, "--from", join(W, "smp-hunt", "results.jsonl"), "--others", "2", "-j", JOBS, "-o", join(W, "smp-verify"), "--json", "--", ...ARGS);
  check(sv.j && (sv.j.verdict === "inconclusive" || sv.j.params?.smp?.cpus === 2), `verify-fix --from an --smp hunt runs the fixed build with --smp too (verdict ${sv.j?.verdict})`);
  const se = exhumo("hunt", BUGGY, "--seeds", "1", ...SA, "--clock", "explore", "-o", join(W, "smp-bad"), "--json", "--", ...ARGS);
  const sx = exhumo("explain", "--from", join(W, "smp-hunt"), "--seed", String(sk?.seed ?? 1), "-o", join(W, "smp-explain"), "--json");
  check(se.code !== 0 && /drop --clock explore/.test(se.out + se.err) && sx.code !== 0 && /does not support --smp/.test(sx.out + sx.err), "--smp is refused with another --clock, and explain refuses --smp seeds");

  // sick-CI machine (--sick gentle): recorded (run.json, header, every result, replay command), replay-identical 3x,
  // inherited by replay --from, with the default clock and with explore; refused by explain
  const KA = ["--sick", "gentle"];
  const kh = exhumo("hunt", BUGGY, "--seeds", "1..6", "-j", JOBS, ...KA, "-o", join(W, "sick-hunt"), "--json", "--", ...ARGS);
  const krs = kh.j?.results ? readFileSync(kh.j.results, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const krun = existsSync(join(W, "sick-hunt", "run.json")) ? JSON.parse(readFileSync(join(W, "sick-hunt", "run.json"), "utf8")) : {};
  check(krs.length === 6 && krs.every((r) => r.clock === "exhumo-clock-1" && r.sickParams?.profile === "gentle" && r.sick?.monoReads > 0 && r.sick.epochMs > 0) && krun.params?.sick?.profile === "gentle" && krun.engine?.sick?.params?.shortMax === 50 && krun.engine.sick.params.fmax === 1.5
    && / --sick gentle /.test(replayCommand("x", 1, krun.params || {}, [])) && !kh.j?.rotation, `--sick recorded in run.json, the engine header and every result (stalls ${krs.map((r) => r.sick?.stalls).join(",")}); no rotation when a schedule is given`);
  const kk = krs.find((r) => r.status !== "ok") || krs[0];
  const kr = kk ? exhumo("replay", "--from", join(W, "sick-hunt"), "--seed", String(kk.seed), "--expect", kk.hash, "--reps", "3", "-o", join(W, "sick-replay"), "--json") : null;
  const kr2 = kk ? exhumo("replay", BUGGY, "--seed", String(kk.seed), ...KA, "--expect", kk.hash, "-o", join(W, "sick-replay2"), "--json", "--", ...ARGS) : null;
  check(kr?.j?.hashMatches && kr.j.repsIdentical && kr.j.reps === 3 && kr.j.params?.sick?.profile === "gentle" && kr2?.j?.hashMatches, `--sick replay seed ${kk?.seed} (${kk?.status}): hash ${kr?.j?.hash} identical 3/3 (--from) and with --sick gentle given by hand`);
  const c1r = readFileSync(s.results, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  check(krs.some((r) => r.hash !== c1r.find((x) => x.seed === r.seed)?.hash) && c1r.every((r) => !("sick" in r) && !("sickParams" in r)), "--sick seeds are other schedules than the default's; default results carry no sick fields");
  const kx = exhumo("hunt", BUGGY, "--seeds", "1..2", "-j", JOBS, "--clock", "explore", ...KA, "-o", join(W, "sick-explore"), "--json", "--", ...ARGS);
  const kxr = kx.j?.results ? readFileSync(kx.j.results, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const kxp = kxr[0] ? exhumo("replay", "--from", join(W, "sick-explore"), "--seed", String(kxr[0].seed), "--expect", kxr[0].hash, "-o", join(W, "sick-explore-replay"), "--json") : null;
  check(kxr.length === 2 && kxr.every((r) => r.clock === "explore" && r.sickParams?.profile === "gentle") && kxp?.j?.hashMatches, `--clock explore --sick gentle: recorded and replayed (hash ${kxp?.j?.hash})`);
  const kxx = exhumo("explain", "--from", join(W, "sick-hunt"), "--seed", String(kk?.seed ?? 1), "-o", join(W, "sick-explain"), "--json");
  const kbad = exhumo("hunt", BUGGY, "--seeds", "1", ...KA, "--smp", "2", "-o", join(W, "sick-bad"), "--json", "--", ...ARGS);
  check(kxx.code !== 0 && /does not support --sick/.test(kxx.out + kxx.err) && kbad.code !== 0 && /--sick does not combine with --smp/.test(kbad.out + kbad.err), "explain refuses --sick seeds; --sick with --smp is refused");

  // the default schedule rotation: a build that never fails gets default, explore + --pp, --sick gentle and
  // explore + --sick gentle (same seeds, sibling dirs); --rotate off keeps the default only
  const ro = exhumo("hunt", FIXED, "--seeds", "1..2", "-j", JOBS, "-o", join(W, "rot-hunt"), "--json", "--", ...ARGS);
  const rot = ro.j?.rotation || [];
  check(ro.code === 0 && rot.map((x) => x.id).join(",") === "default,explore-pp,sick-gentle,explore-sick-gentle" && rot.every((x) => x.runs === 2 && !x.found) && existsSync(join(W, "rot-hunt-sick-gentle", "run.json")) && ro.j.params.clock === "exhumo-clock-1",
    `rotation on a build that never fails: ${rot.map((x) => `${x.id} ${x.fail}/${x.runs}`).join(", ")}`);
  const rf = exhumo("hunt", FIXED, "--seeds", "1..2", "-j", JOBS, "--rotate", "off", "-o", join(W, "rot-off"), "--json", "--", ...ARGS);
  check(rf.code === 0 && !rf.j?.rotation && !existsSync(join(W, "rot-off-explore-pp")), "--rotate off: the default schedule only");

  // explain without llvm: the bundled Go symbolizer gives file:line and function names
  if (!process.env.SKIP_EXPLAIN) {
    const t = Date.now(); const env = { ...process.env, EXHUMO_HOME: join(W, "home"), EXHUMO_NO_LLVM: "1" };
    const r = spawnSync(process.execPath, [CLI, "explain", "--from", join(W, "hunt"), "--seed", String(fs), "--patience", "20", "-o", join(W, "explain-nollvm"), "--json"], { encoding: "utf8", maxBuffer: 64 << 20, env });
    let j = null; try { j = JSON.parse(r.stdout); } catch {}
    console.log(`  $ EXHUMO_NO_LLVM=1 exhumo explain --seed ${fs}  -> exit ${r.status} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
    check(j?.ok && /registry\/registry\.go:\d+/.test(j.text) && /example\.com\/flaky-demo\/registry\.\w+/.test(j.text) && !/note: no symbols/.test(r.stderr), "explain without llvm-symbolizer/llvm-dwarfdump: file:line and function names (bundled Go symbolizer), goroutines attributed");
  }
}

// 9. MCP: scripted agent flow, then the security suite
if (!process.env.SKIP_MCP) {
  const m = spawnSync(process.execPath, [fileURLToPath(new URL("./mcp-client.mjs", import.meta.url)), BUGGY, FIXED, s.failSeeds.slice(0, 2).join(","), JSON.stringify(ARGS)], { encoding: "utf8", env: { ...process.env, EXHUMO_HOME: join(W, "home") } });
  console.log(m.stdout.split("\n").filter((l) => /PASS|FAIL/.test(l)).map((l) => "  mcp:" + l).join("\n"));
  check(m.status === 0, "MCP scripted client (hunt_start -> job_status -> replay -> explain -> verify_fix)");
  const sec = spawnSync(process.execPath, [fileURLToPath(new URL("./mcp-security.mjs", import.meta.url)), CLI, join(W, "mcp-security")], { encoding: "utf8" });
  console.log(sec.stdout.split("\n").filter((l) => /PASS|FAIL/.test(l)).map((l) => "  mcp-security:" + l).join("\n"));
  check(sec.status === 0, "MCP hardening: injection containment, input validation, allow-list");
} else console.log("SKIP MCP");

// 10. -race: the Go race detector inside the guest, when an aarch64 C cross compiler is present (else skipped).
// RACE_IMAGE=<a prebuilt -race initrd of a GoKer kernel> [RACE_ARGS='["-test.v","-test.timeout","30s"]'] also hunts it.
{
  const { raceToolchain } = await import("../lib/build.mjs");
  if (raceToolchain() && !process.env.SKIP_RACE) {
    const RFIX = fileURLToPath(new URL("./fixtures/race", import.meta.url));
    cpSync(RFIX, join(W, "race-a/x/racefix"), { recursive: true }); cpSync(RFIX, join(W, "race-b/racefix"), { recursive: true });
    const ra = exhumo("build", ".", "--test", "--race", "--dir", join(W, "race-a/x/racefix"), "-o", join(W, "race-build-a"), "--json");
    const rb = exhumo("build", ".", "--test", "--race", "--dir", join(W, "race-b/racefix"), "-o", join(W, "race-build-b"), "--json");
    check(ra.j?.race && /\.race\.cpio\.gz$/.test(ra.j.initrd || "") && rb.j?.initrd && sha(ra.j.initrd) === sha(rb.j.initrd), `build --race: static TSan binary, initrd identical from two source paths (sha256 ${ra.j?.initrd ? sha(ra.j.initrd).slice(0, 16) : "-"})`);
    const rh = exhumo("hunt", ra.j?.initrd || "-", "--seeds", "1..2", "-j", JOBS, "-o", join(W, "race-hunt"), "--json", "--", "-test.timeout", "60s");
    const rr = rh.j ? readFileSync(join(W, "race-hunt", "results.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    check(rr.length === 2 && rr.every((r) => r.status !== "ok" && r.sig === "WARNING: DATA RACE"), `-race hunt: the race detector reports the data race on every seed (${rr.map((r) => r.sig).join(", ")})`);
    const rp = exhumo("replay", ra.j?.initrd || "-", "--seed", "1", "--expect", rr.find((r) => r.seed === 1)?.hash || "-", "--reps", "2", "-o", join(W, "race-replay"), "--json", "--", "-test.timeout", "60s");
    check(rp.j?.hashMatches && /WARNING: DATA RACE/.test(rp.out), `-race replay: same hash ${rp.j?.hash} in 2 reps, race report in the output`);
    if (!process.env.SKIP_EXPLAIN) {
      const rx = exhumo("explain", "--from", join(W, "race-hunt"), "--seed", "1", "-o", join(W, "race-explain"), "--json");
      const rl = rx.j?.rootCause?.location;
      check(rx.code === 0 && rx.j?.rootCause?.kind === "data-race" && rl?.file === "counter_test.go" && rl.line === 18 && /race detector reports a data race/.test(rx.j?.text || "") && !/not a race|plain bug/.test(rx.j?.text || ""),
        `explain on a -race seed: the race detector's report, ROOT CAUSE ${rl ? `${rl.file}:${rl.line}` : "-"} (n++), not "a plain bug, not a race"`);
    }
    const fl = exhumo("flaky", "--seeds", "1..2", "-j", JOBS, "--dir", join(W, "race-a/x/racefix"), "-o", join(W, "race-flaky"), "--json", "--", "go", "test", "-race", ".");
    check(fl.j?.race === true && !/-race needs cgo/.test(fl.err), "flaky -- go test -race builds with the race detector (no 'ignored' warning)");
    if (process.env.RACE_IMAGE) {
      const ga = process.env.RACE_ARGS ? JSON.parse(process.env.RACE_ARGS) : ["-test.v", "-test.timeout", "30s"];
      const gh = exhumo("hunt", process.env.RACE_IMAGE, "--seeds", "1..4", "-j", JOBS, "--clock", "explore", "-o", join(W, "race-image"), "--json", "--", ...ga);
      const gr = gh.j ? readFileSync(join(W, "race-image", "results.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
      const g1 = gr.find((r) => r.sig === "WARNING: DATA RACE");
      const gp = g1 ? exhumo("replay", process.env.RACE_IMAGE, "--seed", String(g1.seed), "--clock", "explore", "--chaos", "0", "--jump", "4", "--expect", g1.hash, "--reps", "2", "-o", join(W, "race-image-replay"), "--json", "--", ...ga) : null;
      check(!!g1 && gp?.j?.hashMatches, `RACE_IMAGE explore hunt: ${gr.filter((r) => r.sig === "WARNING: DATA RACE").length}/${gr.length} seeds with a race report, seed ${g1?.seed} replays with hash ${gp?.j?.hash}`);
    }
  } else console.log("SKIP -race (no aarch64 C cross compiler, see exhumo doctor)");
}

console.log(`\n${failures ? `E2E: ${failures} FAILURE(S)` : "E2E: ALL PASS"} in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
process.exit(failures ? 1 : 0);
