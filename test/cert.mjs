// Fix certificates (lib/cert*.mjs): statistics, certify / check-cert end to end on stand-in images (no guest:
// test/fixtures/cert-engine.mjs), the negative case (a "fix" that only lowers the failure rate), tampering, signatures,
// determinism self-check, plans, notifications and the MCP tool. Runs in a few seconds.
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, copyFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import * as K from "../lib/cert.mjs";
import { parseAgentReport } from "../lib/agent.mjs";
import { verifyHistory, applyPolicy, appendHistory, gate } from "../lib/cert-plan.mjs";
import { PLANS } from "../lib/plan.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const W = mkdtempSync(join(tmpdir(), "exhumo-cert-test-"));
let n = 0, failures = 0;
const check = (c, msg) => { n++; console.log(`${c ? "PASS" : "FAIL"} ${msg}`); if (!c) failures++; };
const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;
const env0 = { EXHUMO_EDITION: "hosted", EXHUMO_TEST_ENGINE: join(ROOT, "test/fixtures/cert-engine.mjs"), EXHUMO_HOME: join(W, "home"), EXHUMO_LICENSE: "", EXHUMO_REPO_VISIBILITY: "public", GITHUB_ACTIONS: "", GITLAB_CI: "", GITHUB_EVENT_PATH: "", FAKE_NONDET: "" };
const ex = (args, env = {}) => { const r = spawnSync(process.execPath, [join(ROOT, "bin/exhumo.mjs"), ...args], { cwd: W, encoding: "utf8", env: { ...process.env, ...env0, ...env } }); let j = null; try { j = JSON.parse(r.stdout); } catch {} return { ...r, j }; };
const img = (name, doc) => { const f = join(W, `${name}.cpio.gz`); writeFileSync(f, gzipSync(Buffer.from(JSON.stringify({ name, ...doc })))); return f; };

// ---- 1. statistics: exact one-sided Clopper-Pearson
check(near(K.cpUpper(0, 24), 1 - Math.pow(0.05, 1 / 24), 1e-12) && near(K.cpUpper(3, 50), 0.147837, 1e-5) && near(K.cpLower(3, 50), 0.016552, 1e-5) && near(K.cpLower(1, 152), 0.000337, 1e-6) && near(K.cpLower(24, 24), Math.pow(0.05, 1 / 24), 1e-12),
  "Clopper-Pearson bounds match reference values (0/24, 3/50, 1/152, 24/24)");
check(K.computeClaim({ k: 24, n: 24, kf: 0, nf: 48 }).level === "fixed" && K.computeClaim({ k: 1, n: 152, kf: 0, nf: 101 }).level === "passes" && K.computeClaim({ k: 27, n: 30, kf: 6, nf: 60 }).level === "reduced" && K.computeClaim({ k: 3, n: 30, kf: 2, nf: 30 }).level === "not-fixed",
  "claim levels: fixed / passes (rare bug, too few runs) / reduced / not-fixed");
check(K.runsToBeat(0.3) === 9 && K.cpUpper(0, 9) < 0.3 && K.cpUpper(0, 8) >= 0.3, "runsToBeat gives the smallest N with a 0/N bound below the rate");
check(K.canonical({ b: 1, a: [2, { d: null, c: "x" }] }) === '{"a":[2,{"c":"x","d":null}],"b":1}', "canonical JSON: sorted keys, no whitespace");

// ---- 2. certify: a real fix is proven, and check-cert re-executes it
const buggy = img("buggy", { rate: 0.9 }), fixed = img("fixed", {}), reduced = img("reduced", { rate: 0.25 }), rare = img("rare", { fail: [7] });
const c1 = ex(["certify", buggy, fixed, "--seeds", "1..20", "-j", "1", "-o", "c1", "--repo-url", "https://example.com/acme/svc", "--buggy-commit", "a".repeat(40), "--fixed-commit", "b".repeat(40), "--json", "--", "-test.run", "^TestX$"]);
const cert1 = existsSync(join(W, "c1/certificate.json")) ? JSON.parse(readFileSync(join(W, "c1/certificate.json"), "utf8")) : null;
check(c1.status === 0 && c1.j?.level === "fixed" && cert1?.claim.proven === true, `certify: a real fix is PROVEN (exit ${c1.status}, ${c1.j?.claim?.statement?.slice(0, 90)})`);
check(cert1 && cert1.schema === "exhumo-cert/1" && cert1.id === K.certId(cert1) && /^[0-9a-f]{64}$/.test(cert1.images.buggy.sha256) && /^[0-9a-f]{64}$/.test(cert1.engine.unkernelWasm) && cert1.schedule.params.clock === "exhumo-clock-1" && cert1.subject.test === "TestX" && cert1.buggy.results.length === 20,
  "certificate: content id, image and wasm SHA-256, clock config, subject, every buggy seed with its hash");
{ const { validate, loader } = await import("./schema-lite.mjs"); const errs = cert1 ? validate(cert1, "certificate.schema.json", loader(join(ROOT, "schemas/v1"))) : ["no certificate"]; check(!errs.length, `certificate.json validates against schemas/v1/certificate.schema.json${errs.length ? `: ${errs.slice(0, 3).join("; ")}` : ""}`); }
check(cert1 && cert1.buggy.results.filter((r) => r.status !== "ok").every((r) => cert1.fixed.results.some((f) => f.seed === r.seed)) && cert1.fixed.fresh, "fixed side: every buggy-failing seed plus a fresh range");
check(["summary.md", "comment.md", "badge.svg"].every((f) => existsSync(join(W, "c1", f))) && /Before\*\* \(buggy\) \| failed \*\*\d+\/20\*\*/.test(readFileSync(join(W, "c1/summary.md"), "utf8")) && /passed \*\*\d+\/\d+\*\* seeds/.test(readFileSync(join(W, "c1/summary.md"), "utf8")),
  "summary.md leads with before failed X/N, after passed N/N, the claim and the re-check command");
const cm = readFileSync(join(W, "c1/comment.md"), "utf8");
check(cm.startsWith("<!-- exhumo-certificate -->") && /<!-- exhumo-data:v1 \{.*"kind":"certificate".*\} -->/.test(cm) && !/https?:\/\/(?!example\.com|www\.w3)/.test(readFileSync(join(W, "c1/badge.svg"), "utf8")), "comment.md: upsert marker + hidden JSON (kind certificate); badge.svg makes no external request");
const a1 = parseAgentReport(ex(["certify", buggy, fixed, "--seeds", "1..20", "-j", "1", "-o", "c1a", "--format", "agent", "--", "-test.run", "^TestX$"]).stdout);
check(/^PROVEN: buggy fails \d+\/20 seeds, fixed passes \d+\/\d+/.test(a1.sections.VERDICT || "") && /Proven by Exhumo: certificate [0-9a-f]{12}/.test(a1.sections["NEXT ACTION"] || "") && /check-cert/.test(a1.sections.REPRO || ""), "agent format: VERDICT PROVEN, the citation to paste and the check command");
const k1 = ex(["check-cert", "c1/certificate.json", "--all", "--buggy-image", buggy, "--fixed-image", fixed, "--json"]);
check(k1.status === 0 && k1.j?.verdict === "verified" && k1.j.checked === k1.j.total, `check-cert --all: VERIFIED, ${k1.j?.checked}/${k1.j?.total} seeds re-run identical`);
// images found next to the certificate by name or digest (--images)
const k1b = ex(["check-cert", "c1/certificate.json", "--images", W, "--sample", "4", "--sample-seed", "7", "--json"]);
check(k1b.status === 0 && k1b.j?.checked >= 4 && k1b.j.images.buggy.how !== undefined, `check-cert --images <dir> --sample 4: images found (${k1b.j?.images?.buggy?.how}), ${k1b.j?.checked} seeds`);
spawnSync("mkdir", ["-p", join(W, "e1/e2")]); copyFileSync(join(W, "c1/certificate.json"), join(W, "e1/e2/certificate.json"));
const k1c = ex(["check-cert", "e1/e2/certificate.json", "--json"]);
check(k1c.status === 2 && k1c.j?.verdict === "cannot-check", "check-cert without the images: CANNOT CHECK (exit 2), never VERIFIED");
// capsules: certify writes the buggy capsule (its failing seeds) and the fixed capsule; check-cert works from them alone
{
  const cc = cert1?.capsules;
  check(cc?.format === "exhumo.capsule/2" && cc.buggy?.file === "capsules/buggy.capsule" && /^[0-9a-f]{64}$/.test(cc.buggy.sha256 || "") && /^sha256:[0-9a-f]{64}$/.test(cc.buggy.id || "") && cc.buggy.image === cert1.images.buggy.sha256 && cc.fixed.image === cert1.images.fixed.sha256
    && K.expandSeeds(cc.buggy.seeds).join(",") === cert1.buggy.results.filter((r) => r.status !== "ok").map((r) => r.seed).join(","), `certificate references its capsules: buggy (failing seeds ${cc?.buggy?.seeds}), fixed (image ${cc?.fixed?.image?.slice(0, 12)})`);
  const { openCapsule } = await import("../lib/capsule.mjs");
  const bc = existsSync(join(W, "c1/capsules/buggy.capsule")) ? openCapsule(join(W, "c1/capsules/buggy.capsule")) : null;
  check(bc && bc.view.format === "exhumo.capsule/2" && bc.view.image.sha256 === cert1.images.buggy.sha256 && bc.view.seeds.length + 1 === cert1.buggy.results.filter((r) => r.status !== "ok").length && bc.view.run.params.clock === cert1.schedule.params.clock, `buggy.capsule: the buggy image, the first failing seed and ${bc?.view?.seeds?.length} more, the certificate's schedule`);
  spawnSync("mkdir", ["-p", join(W, "cap-only/capsules")]); copyFileSync(join(W, "c1/certificate.json"), join(W, "cap-only/certificate.json"));
  for (const f of ["buggy", "fixed"]) copyFileSync(join(W, `c1/capsules/${f}.capsule`), join(W, `cap-only/capsules/${f}.capsule`));
  const kc = ex(["check-cert", "cap-only/certificate.json", "--all", "--json"]);
  check(kc.status === 0 && kc.j?.verdict === "verified" && kc.j.images.buggy.how === "capsule" && kc.j.images.fixed.how === "capsule" && kc.j.checked === kc.j.total, `check-cert from the capsules alone (no images, no rebuild): VERIFIED, ${kc.j?.checked}/${kc.j?.total} seeds`);
  const bad = readFileSync(join(W, "cap-only/capsules/fixed.capsule")); bad[bad.length - 1] ^= 1; writeFileSync(join(W, "cap-only/capsules/fixed.capsule"), bad);
  const kd = ex(["check-cert", "cap-only/certificate.json", "--json"]);
  check(kd.status !== 0 && kd.j?.verdict !== "verified" && /capsule/.test(JSON.stringify(kd.j?.problems || kd.j?.reason || "")), `a modified capsule is refused (exit ${kd.status}): ${String(kd.j?.problems?.[0] || kd.j?.reason || "").slice(0, 80)}`);
  const kv = ex(["capsule", "verify", "c1/capsules/buggy.capsule", "--all", "--json"]);
  check(kv.status === 0 && kv.j?.verdict === "verified" && kv.j.rows.length === bc?.view?.seeds?.length + 1, `exhumo capsule verify --all on the buggy capsule: ${kv.j?.rows?.length} seeds re-run identical`);
}

// ---- 3. negative: a "fix" that only lowers the failure rate is NOT certified
const c2 = ex(["certify", buggy, reduced, "--seeds", "1..20", "--fresh", "40", "-j", "1", "-o", "c2", "--json", "--", "-test.run", "^TestX$"]);
check(c2.status === 1 && c2.j?.level === "reduced" && c2.j.proven === false && c2.j.fixed.failing.length > 0, `rate-reducing "fix": level reduced, exit 1, still fails ${c2.j?.fixed?.failing?.length}/${c2.j?.fixed?.runs}`);
check(/NOT a fix/.test(readFileSync(join(W, "c2/summary.md"), "utf8")) && /not a fix/.test(readFileSync(join(W, "c2/badge.svg"), "utf8")) && !/Proven by Exhumo/.test(readFileSync(join(W, "c2/summary.md"), "utf8")), "its summary and badge say NOT a fix, never Proven");
const c3 = ex(["certify", rare, fixed, "--seeds", "1..30", "-j", "1", "-o", "c3", "--json", "--", "-test.run", "^TestX$"]);
check(c3.status === 2 && c3.j?.level === "passes" && !c3.j.proven && c3.j.claim.runsNeeded > c3.j.fixed.runs, `rare bug (1/30): passes ${c3.j?.fixed?.runs}/${c3.j?.fixed?.runs} but NOT proven (needs ${c3.j?.claim?.runsNeeded} runs), exit 2`);
// a buggy rate too low to prove within the plan: certify first probes other schedules on the buggy image
// (lib/cert-probe.mjs). Nothing raises the rare bug's rate: the default schedule is kept, and the result says how
// many runs a proof needs against what the plan can run.
check(c3.j?.probe && c3.j.probe.chosen === null && c3.j.probe.tried.length === 4 && c3.j.probe.tried.every((t) => t.runs === 10 && t.failing === 0) && c3.j.params.clock === "exhumo-clock-1" && !c3.j.params.smp
  && c3.j.budget?.needed === c3.j.claim.runsNeeded && c3.j.budget.maxFresh === 200 && c3.j.budget.withinPlan === false,
  `rare bug: schedules probed (${c3.j?.probe?.tried?.map((t) => `${t.flags} ${t.failing}/${t.runs}`).join(", ")}), none chosen; needs ${c3.j?.budget?.needed} runs, the Free plan runs up to ${c3.j?.budget?.maxFresh} fresh seeds`);
{ const t = ex(["certify", rare, fixed, "--seeds", "1..30", "-j", "1", "-o", "c3t", "--", "-test.run", "^TestX$"]);
  check(t.status === 2 && /^NOT PROVEN \(passes\)/.test(t.stdout) && /schedules probed on the buggy image \(seeds 900001\.\.900010\): --smp 2: 0\/10, --clock explore --pp p=0\.1,qmax=5000,jump=4: 0\/10, --sick gentle: 0\/10, --clock explore --sick gentle: 0\/10; none raised/.test(t.stdout)
    && /the Free plan runs up to 200 fresh seeds per certificate/.test(t.stdout) && !/certify again with --fresh/.test(t.stdout), "text output: the probe, and the runs needed against the plan limit (no impossible --fresh suggestion)");
  const a = parseAgentReport(ex(["certify", rare, fixed, "--seeds", "1..30", "-j", "1", "-o", "c3a", "--format", "agent", "--", "-test.run", "^TestX$"]).stdout).sections;
  check(/^NOT PROVEN/.test(a.VERDICT || "") && /^none within the Free plan: >= \d+ passing runs are needed/.test(a["NEXT ACTION"] || "") && /probed schedules did not raise/.test(a.CONFIDENCE || ""), "agent format: NOT PROVEN, NEXT ACTION says the plan cannot prove it and how to raise the rate"); }
// a schedule that raises the rate a lot (--smp 2 here) becomes the certificate's schedule: the buggy planned seeds run
// again under it (the probe's seeds are not part of the claim), the fix is PROVEN, and check-cert re-runs it
const rareSmp = img("rare-smp", { fail: [7], smpRate: 0.8 });
const c7 = ex(["certify", rareSmp, fixed, "--seeds", "1..30", "-j", "1", "-o", "c7", "--json", "--", "-test.run", "^TestX$"]);
const cert7 = existsSync(join(W, "c7/certificate.json")) ? JSON.parse(readFileSync(join(W, "c7/certificate.json"), "utf8")) : null;
check(c7.status === 0 && c7.j?.level === "fixed" && cert7?.schedule.params.smp?.cpus === 2 && cert7.schedule.params.clock === "exhumo-smp-1" && cert7.schedule.probe?.chosen === "--smp 2"
  && cert7.schedule.probe.baseline.failing === 1 && cert7.schedule.probe.baseline.runs === 30 && cert7.claim.buggyRuns === 30 && cert7.buggy.planned === "1..30",
  `low buggy rate (1/30): the probe picks --smp 2 (${cert7?.schedule?.probe?.tried?.map((t) => `${t.flags} ${t.failing}/${t.runs}`).join(", ")}), buggy ${cert7?.claim?.buggyFail}/30 under it, PROVEN`);
check(cert7 && [...cert7.buggy.results, ...cert7.fixed.results].every((r) => r.seed < 900001) && cert7.claim.buggyFail === cert7.buggy.results.filter((r) => r.status !== "ok").length
  && JSON.stringify(K.computeClaim({ k: cert7.claim.buggyFail, n: cert7.claim.buggyRuns, kf: cert7.claim.fixedFail, nf: cert7.claim.fixedRuns })) === JSON.stringify(cert7.claim),
  "the probe's seeds are not in the certificate; its claim is computed from the certificate's own counts (same statistics, same 4x rule)");
{ const { validate, loader } = await import("./schema-lite.mjs"); const errs = cert7 ? validate(cert7, "certificate.schema.json", loader(join(ROOT, "schemas/v1"))) : ["no certificate"]; check(!errs.length, `a probed certificate validates against schemas/v1/certificate.schema.json${errs.length ? ": " + errs.slice(0, 3).join("; ") : ""}`); }
{ const k7 = ex(["check-cert", "c7/certificate.json", "--all", "--buggy-image", rareSmp, "--fixed-image", fixed, "--json"]);
  check(k7.status === 0 && k7.j?.verdict === "verified", `check-cert --all re-runs the probed certificate under its recorded schedule (${k7.j?.verdict})`);
  const t = ex(["certify", rareSmp, fixed, "--seeds", "1..30", "-j", "1", "-o", "c7t", "--", "-test.run", "^TestX$"]);
  check(t.status === 0 && /^PROVEN/.test(t.stdout) && /\nschedule: --smp 2 \(chosen by a probe: the default schedule failed 1\/30 buggy seeds; probed --smp 2: \d+\/10/.test(t.stdout) && /Schedule: `--smp 2`, chosen by a probe/.test(readFileSync(join(W, "c7t/summary.md"), "utf8")),
    "text output and summary.md say which schedule was used and why");
  const off = ex(["certify", rareSmp, fixed, "--seeds", "1..30", "-j", "1", "-o", "c7o", "--probe", "off", "--json", "--", "-test.run", "^TestX$"]);
  const own = ex(["certify", rareSmp, fixed, "--seeds", "1..30", "-j", "1", "-o", "c7c", "--chaos", "0.05", "--json", "--", "-test.run", "^TestX$"]);
  check(off.j?.level === "passes" && !off.j.probe && !off.j.params.smp && own.j?.level === "passes" && !own.j.probe, "--probe off, or a schedule given by the user: nothing is probed"); }
// verify-fix: the same probe; text output and the agent format give the same verdict
{ const v = ex(["verify-fix", rareSmp, fixed, "--seeds", "1..30", "-j", "1", "-o", "v7", "--", "-test.run", "^TestX$"]);
  const vj = existsSync(join(W, "v7/verify.json")) ? JSON.parse(readFileSync(join(W, "v7/verify.json"), "utf8")) : null;
  check(v.status === 0 && /^FIXED: 0\/\d+ runs fail on the fixed build\n/.test(v.stdout) && /\nschedule: --smp 2 \(chosen by a probe/.test(v.stdout) && vj?.probe?.chosen === "--smp 2" && vj.params.smp?.cpus === 2 && vj.pAllPassByChance < 1e-3,
    `verify-fix: the probe picks --smp 2, FIXED with P(luck) ${vj?.pAllPassByChance}`);
  // after FIXED: next names certify on the same two images (the probe's schedule is left to certify's own probe), and
  // P(luck) is a value or a bound, never 0
  const va = parseAgentReport(ex(["verify-fix", rareSmp, fixed, "--seeds", "1..30", "-j", "1", "-o", "v7a", "--format", "agent", "--", "-test.run", "^TestX$"]).stdout).sections;
  check(/\nnext: exhumo certify \S+ \S+ -- -test\.run '\^TestX\$'   # a fix certificate/.test(v.stdout) && !/ --smp /.test(v.stdout.split("\nnext: ")[1] || "") && /P\(all \d+ pass by luck if the bug were still there\) (= \d\.\de-\d+|< 1e-20)\n/.test(v.stdout) && !/P\(luck\)=0\b|\) = 0\b/.test(v.stdout)
    && vj.pAllPassByChance > 0 && /^exhumo certify \S+ \S+ --format agent -- /.test(va["NEXT ACTION"] || ""), `verify-fix FIXED: next is ${(v.stdout.split("\nnext: ")[1] || "").trim().slice(0, 90)}; P(luck) ${vj?.pAllPassByChance}`);
  const w = ex(["verify-fix", rare, fixed, "--seeds", "1..30", "-j", "1", "-o", "v8", "--", "-test.run", "^TestX$"]);
  const wa = parseAgentReport(ex(["verify-fix", rare, fixed, "--seeds", "1..30", "-j", "1", "-o", "v8a", "--format", "agent", "--", "-test.run", "^TestX$"]).stdout).sections;
  check(w.status === 0 && w.stdout.split("\n")[0] === wa.VERDICT && /^FIXED \(WEAK EVIDENCE\): 0\/21 runs fail, but P\(luck\)=\d\.\de-1 is above 0\.001$/.test(wa.VERDICT || "") && /\nnext: exhumo verify-fix .* --others \d+ -- -test\.run/.test(w.stdout) && !/--format agent/.test(w.stdout),
    `verify-fix text and agent format: same verdict (${wa.VERDICT}), the next command in both`); }
const c4 = ex(["certify", fixed, img("fixed2", { x: 1 }), "--seeds", "1..10", "-j", "1", "-o", "c4", "--json"]);
check(c4.status === 2 && c4.j?.verdict === "inconclusive" && !existsSync(join(W, "c4/certificate.json")), "no failing seed on the buggy image: no certificate");
const c5 = ex(["certify", buggy, fixed, "--seeds", "1..10", "-j", "1", "-o", "c5", "--json"], { FAKE_NONDET: "1" });
check(c5.status === 3 && c5.j?.verdict === "non-deterministic" && !existsSync(join(W, "c5/certificate.json")), "self-check: runs that do not repeat bit for bit get no certificate");

// ---- 4. tampering
const tdir = (name, cert) => { const f = join(W, `${name}.json`); writeFileSync(f, JSON.stringify(cert, null, 1)); return f; };
const t = structuredClone(cert1); const fr = t.fixed.results.find((r) => r.status === "ok"); fr.hash = "0123456789ab";
const k2 = ex(["check-cert", tdir("t-hash", t), "--buggy-image", buggy, "--fixed-image", fixed, "--json"]);
check(k2.status === 1 && k2.j?.problems.some((p) => /content hash mismatch/.test(p)), "tamper: an edited hash breaks the content id (FAILED)");
const t2 = K.seal(t); // a forger who also recomputes the id
const k3 = ex(["check-cert", tdir("t-reseal", t2), "--all", "--buggy-image", buggy, "--fixed-image", fixed, "--json"]);
check(k3.status === 1 && k3.j?.problems.some((p) => new RegExp(`fixed seed ${fr.seed}: the certificate says ok 0123456789ab`).test(p)), "tamper: a re-sealed forged hash is caught by re-execution");
// the negative case made to look proven: failing fixed runs recorded as passes, claim recomputed, id re-sealed
const c2cert = JSON.parse(readFileSync(join(W, "c2/certificate.json"), "utf8")); const forged = structuredClone(c2cert);
const passHash = forged.fixed.results.find((r) => r.status === "ok").hash;
for (const r of forged.fixed.results) if (r.status !== "ok") { r.status = "ok"; r.hash = passHash; delete r.sig; delete r.match; }
forged.claim = K.computeClaim({ k: forged.buggy.results.filter((r) => r.status !== "ok").length, n: forged.buggy.results.length, kf: 0, nf: forged.fixed.results.length });
const k4s = ex(["check-cert", tdir("t-forged", K.seal(forged)), "--images", W, "--json"]);
const k4 = ex(["check-cert", join(W, "t-forged.json"), "--images", W, "--all", "--json"]);
check(K.checkStructure(K.seal(forged)).ok && k4.status === 1 && k4.j.problems.filter((p) => /fixed seed \d+: the certificate says ok/.test(p)).length === c2.j.fixed.failing.length,
  `tamper: the reduced fix forged as "fixed" (consistent claim, valid id) fails check-cert --all on all ${c2.j?.fixed?.failing?.length} forged seeds (default sample caught ${k4s.j?.problems?.length ? "it" : "nothing this time"})`);
const t3 = structuredClone(cert1); t3.claim.level = "fixed"; t3.claim.fixedRateUpper = 0.0001;
check(!K.checkStructure(K.seal(t3)).ok && K.checkStructure(K.seal(t3)).problems.some((p) => /claim.fixedRateUpper/.test(p)), "tamper: an inflated claim does not match the counts");
const t4 = structuredClone(cert1); t4.fixed.results = t4.fixed.results.slice(0, -3);
check(K.checkStructure(K.seal(t4)).problems.some((p) => /planned seed\(s\) have no result/.test(p)), "tamper: dropped runs are detected (planned seeds without a result)");
const t5 = structuredClone(cert1); t5.claim.confidence = 0.5; t5.claim = { ...K.computeClaim({ k: t5.claim.buggyFail, n: t5.claim.buggyRuns, kf: 0, nf: t5.claim.fixedRuns, conf: 0.5 }) };
check(K.checkStructure(K.seal(t5)).problems.some((p) => /confidence 0.5/.test(p)), "tamper: a lowered confidence level is refused");
const swapped = join(W, "swapped.cpio.gz"); copyFileSync(reduced, swapped);
const k5 = ex(["check-cert", "c1/certificate.json", "--buggy-image", buggy, "--fixed-image", swapped, "--json"]);
check(k5.status === 1 && k5.j?.problems.some((p) => /image: .*fixed image/.test(p)), "tamper: another fixed image (wrong SHA-256) fails the check");

// ---- 5. signatures (optional): valid, modified, pinned signer
const kg = ex(["certify", "--keygen", join(W, "k/key.pem"), "--json"]);
const c6 = ex(["certify", buggy, fixed, "--seeds", "1..10", "-j", "1", "-o", "c6", "--sign-key", join(W, "k/key.pem"), "--json"]);
const cert6 = JSON.parse(readFileSync(join(W, "c6/certificate.json"), "utf8"));
check(kg.status === 0 && c6.status === 0 && K.verifySignature(cert6).ok && K.verifySignature(cert6, readFileSync(join(W, "k/key.pem.pub"), "utf8")).pinned === true, "ed25519: signed certificate verifies, pinned to the user's public key");
const t6 = K.seal({ ...structuredClone(cert6), created: "2020-01-01T00:00:00.000Z", signature: cert6.signature });
const t6s = { ...t6, signature: cert6.signature };
check(K.verifySignature(t6s).ok === false && K.verifySignature(cert6, K.keygen().publicPem).pinned === false, "ed25519: a modified signed certificate fails; another signer is rejected when one is pinned");
const k6 = ex(["check-cert", "c6/certificate.json", "--buggy-image", buggy, "--fixed-image", fixed, "--pubkey", join(W, "k/key.pem.pub"), "--json"]);
check(k6.status === 0 && k6.j?.signature?.ok && k6.j.signature.pinned, "check-cert --pubkey: verified and signed by the required key");

// ---- 6. plans (lib/plan.mjs: a signed licence; Free without one). Limits never break a command.
const p1 = ex(["certify", buggy, fixed, "--seeds", "1..10", "-j", "1", "-o", "p1", "--visibility", "private", "--json"]);
check(p1.status === 0 && p1.j?.level === "fixed" && p1.j.gated?.needs === "team" && existsSync(join(W, "p1/certificate.json")) && !existsSync(join(W, "p1/comment.md")) && /Team/.test(readFileSync(join(W, "p1/summary.md"), "utf8")),
  "Free, private repository: the fix is verified and the certificate saved locally; no PR comment or badge, the summary says Team");
const p3 = ex(["certify", buggy, fixed, "--seeds", "1..10", "-j", "1", "-o", "p3", "--json"], { EXHUMO_REPO_VISIBILITY: "" });
check(p3.j?.visibility === "local" && !p3.j.gated && existsSync(join(W, "p3/badge.svg")) && existsSync(join(W, "p3/comment.md")), `Free, a directory without a git remote: local, not private; badge.svg and comment.md are written (${p3.j?.visibility})`);
const n1 = ex(["cert-notify", "p1/certificate.json", "--to", "github,slack", "--repo", "acme/svc", "--pr", "1", "--json"]);
check(n1.status === 0 && n1.j.gated.length === 2 && JSON.parse(readFileSync(join(W, "p1/notify/github.json"), "utf8")).preview === true, "cert-notify on that certificate: previews only, never sent");
const p2 = ex(["certify", buggy, fixed, "--seeds", "1..80", "-j", "1", "-o", "p2", "--confidence", "0.99", "--json"]);
check(p2.status === 0 && p2.j?.claim?.confidence === 0.95 && p2.j.buggy.runs === 60 && p2.j.notices.length === 2, `Free: 99% confidence and 80 seeds are brought down to 95% and 60 seeds, with notices (${p2.j?.notices?.join(" | ")?.slice(0, 140)})`);
const gt = gate({ confidence: "0.99", visibility: "private" }, { plan: PLANS.team, root: W }), gb = gate({}, { plan: PLANS.business, root: W }), gf = (() => { const g = join(W, "remote-repo"), c = process.cwd(); mkdirSync(g, { recursive: true }); spawnSync("git", ["init", "-q"], { cwd: g }); spawnSync("git", ["remote", "add", "origin", "https://example.invalid/acme/svc.git"], { cwd: g }); process.chdir(g); try { return gate({}, { plan: PLANS.free, root: g, env: {} }); } finally { process.chdir(c); } })();
check(!gt.gated && gt.confidence === 0.99 && gt.maxBuggySeeds === 2000 && !gt.allowsPolicy && gb.allowsPolicy && gb.allowsHistory && gf.gated?.needs === "team",
  "Team: private repositories, 99%, larger budgets; Business: policies and history; Free with an unknown visibility needs Team");
check(K.computeClaim({ k: 24, n: 24, kf: 0, nf: 48, conf: 0.99 }).level === "fixed" && K.cpUpper(0, 48, 0.99) > K.cpUpper(0, 48), "the claim at 99% is wider than at 95% for the same runs");
for (let i = 0; i < 2; i++) appendHistory(cert1, `c${i}/certificate.json`, { root: W });
const hf = join(W, ".exhumo/certs/history.jsonl"); const h = verifyHistory(hf);
const hl = readFileSync(hf, "utf8").split("\n"); writeFileSync(join(W, "h2.jsonl"), [hl[0].replace('"level":"fixed"', '"level":"passes"'), ...hl.slice(1)].join("\n"));
check(h.ok && h.entries === 2 && !verifyHistory(join(W, "h2.jsonl")).ok, "certificate history (audit log): hash-chained, an edited entry is detected");
writeFileSync(join(W, "policy.json"), JSON.stringify({ require_level: "fixed", min_confidence: 0.99 }));
const k9 = ex(["check-cert", "c1/certificate.json", "--images", W, "--policy", join(W, "policy.json"), "--json"]);
check(k9.status === 2 && k9.j?.policy?.evaluated === false && /Business/.test(k9.j.policy.upsell.text), "merge policy on Free: the certificate is checked, the policy is not evaluated (Business)");
check(applyPolicy(cert1, { verdict: "verified", all: true }, { require_level: "fixed", min_confidence: 0.99 }).problems.some((x) => /0.95 < 0.99/.test(x)) && applyPolicy(cert1, { verdict: "verified", all: true }, { require_level: "fixed", require_full_check: true }).ok,
  "policy: rejects a 95% certificate when 99% is required, passes a verified proven one");
check(applyPolicy(cert1, { verdict: "failed" }, { require_level: "fixed" }).ok === false, "policy never passes a certificate whose check failed");

// ---- 7. outputs: PR comment, check run, GitLab, Slack, Jira, Linear (dry run)
const nt = ex(["cert-notify", "c2/certificate.json", "--to", "github,github-check,gitlab,gitlab-status,slack,jira,linear,webhook", "--repo", "acme/svc", "--pr", "7", "--sha", "c".repeat(40), "--json"]);
const R = (t) => JSON.parse(readFileSync(join(W, "c2/notify", `${t}.json`), "utf8"));
check(nt.status === 0 && nt.j.dryRun && nt.j.targets.length === 8, "cert-notify: 8 targets, dry run by default");
check(R("github").url.endsWith("/repos/acme/svc/issues/7/comments") && R("github").body.body.startsWith("<!-- exhumo-certificate -->") && R("github-check").body.conclusion === "failure" && R("github-check").body.head_sha === "c".repeat(40) && R("gitlab-status").body.state === "failed",
  "GitHub comment (upsert marker) and check run, GitLab status: a rate-reducing fix is a failing check");
const nt1 = ex(["cert-notify", "c1/certificate.json", "--to", "github-check,slack", "--repo", "acme/svc", "--json"]);
const sl = JSON.parse(readFileSync(join(W, "c1/notify/slack.json"), "utf8"));
check(JSON.parse(readFileSync(join(W, "c1/notify/github-check.json"), "utf8")).body.conclusion === "success" && sl.body.blocks[1].fields.some((f) => /Before \(buggy\)\*\nfailed \d+\/20/.test(f.text)) && /\$\{SLACK_WEBHOOK_URL\}/.test(sl.url), "a proven fix: success check run; Slack shows before/after, secrets as ${ENV} placeholders");
check(JSON.stringify(R("jira")).includes("Before (buggy)") && R("linear").body.query.includes("issueCreate") && !/(ghp_|xox[bp]-|sk-)/.test(JSON.stringify([R("jira"), R("linear"), R("webhook")])), "Jira (ADF) and Linear (GraphQL) bodies, no secrets");
const bad = ex(["cert-notify", join(W, "t-hash.json"), "--to", "slack", "--json"]);
check(bad.status === 3, "cert-notify refuses an inconsistent (tampered) certificate");

// ---- 8. MCP: certify_fix
{
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const c = new Client({ name: "cert-test", version: "0" });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "bin/exhumo.mjs"), "mcp"], cwd: W, env: { ...process.env, ...env0, EXHUMO_MCP_ROOTS: W }, stderr: "ignore" }));
  const tools = (await c.listTools()).tools;
  const t = tools.find((x) => x.name === "certify_fix");
  check(!!t && t.inputSchema.properties.format?.enum?.join() === "agent,json", "MCP: certify_fix is listed and takes format agent | json");
  let r = await c.callTool({ name: "certify_fix", arguments: { buggy: "buggy.cpio.gz", fixed: "fixed.cpio.gz", seeds: "1..12", args: ["-test.run", "^TestX$"], wait_seconds: 60 } });
  let txt = r.content[0].text;
  for (let i = 0; i < 20 && /RUNNING|STARTED/.test(txt); i++) { const id = txt.match(/job_id="([^"]+)"/)?.[1]; r = await c.callTool({ name: "job_status", arguments: { job_id: id, wait_seconds: 10 } }); txt = r.content[0].text; }
  check(/VERDICT: PROVEN/.test(txt) && /Proven by Exhumo: certificate [0-9a-f]{12}/.test(txt), "MCP certify_fix: VERDICT PROVEN with the citation");
  const e = await c.callTool({ name: "certify_fix", arguments: { buggy: "/etc/passwd", fixed: "fixed.cpio.gz" } });
  check(e.isError && /invalid input/.test(e.content[0].text), "MCP certify_fix: paths outside the allowed roots are refused");
  await c.close();
}

rmSync(W, { recursive: true, force: true });
console.log(`\n${n - failures}/${n} passed`);
process.exit(failures ? 1 : 0);
