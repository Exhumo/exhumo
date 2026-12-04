// Tests for `exhumo ui` (data model, server access rules, proof redaction) and the pure parts of `exhumo record`.
// No engine run: fixtures are written to a temp dir.  node test/ui.mjs
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Workspace, locateIn, pickRace } from "../lib/ui-data.mjs";
import { createUiServer } from "../lib/ui-server.mjs";
import { proofHtml, redact } from "../lib/ui-proof.mjs";
import { compact } from "../lib/record.mjs";

let n = 0; const ok = (name) => { n++; console.log(`ok ${n} ${name}`); };
const root = mkdtempSync(join(tmpdir(), "exhumo-ui-"));
try {
  // a module with one package, a hunt, an explain report, a fix check and a recording
  writeFileSync(join(root, "go.mod"), "module example.com/demo\n\ngo 1.22\n");
  mkdirSync(join(root, "reg")); writeFileSync(join(root, "reg", "reg.go"), Array.from({ length: 40 }, (_, i) => `// line ${i + 1}`).join("\n"));
  const H = join(root, ".exhumo", "flaky", "example.com_demo_reg"); mkdirSync(join(H, "out"), { recursive: true });
  const params = { mode: "boot", at: null, clock: "exhumo-clock-1", chaos: 0.05, jump: 4, step: 0.02, jitter: 1, mem: 256, kenv: "" };
  writeFileSync(join(H, "run.json"), JSON.stringify({ tool: "exhumo", created: "2026-12-01T10:00:00Z", initrd: join(root, ".exhumo/flaky/build/reg.test.cpio.gz"), initrdSha: "abcdef123456", args: ["-test.timeout", "120s"], clock: "exhumo-clock-1", params, seeds: "1..3", label: "example.com/demo/reg" }));
  writeFileSync(join(H, "results.jsonl"), [
    { seed: 2, rep: 0, clock: "exhumo-clock-1", status: "FAIL", match: true, hash: "bad000000002", exit: 256, sig: null, tests: ["TestX"], secs: 1, vms: 300 },
    { seed: 1, rep: 0, clock: "exhumo-clock-1", status: "ok", match: false, hash: "good00000001", exit: 0, sig: null, tests: [], secs: 1, vms: 400 },
    { seed: 3, rep: 0, clock: "exhumo-clock-1", status: "ok", match: false, hash: "good00000001", exit: 0, sig: null, tests: [], secs: 1, vms: 410 },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(join(H, "out", "seed-2.txt"), "init: lo up\r\n--- FAIL: TestX (0.01s)\r\n    x_test.go:9: boom /home/alice/secret\r\nFAIL\r\nKA_DONE status=256\r\n");
  const E = join(root, ".exhumo", "explain-2"); mkdirSync(E);
  const victim = { who: "G33", where: "example.com/demo/reg.dial ./example.com/demo/reg/reg.go:35", how: "switched-out", read: 10 };
  writeFileSync(join(E, "report.json"), JSON.stringify({ seed: 2, sig: "FAIL|--- FAIL: TestX", jumpsBefore: 60, jumpsAfter: 3, runs: 20, secs: 30, essential: [
    { read: 5, why: "syscall", frames: [{ fn: "example.com/demo/reg.dial", fl: "./example.com/demo/reg/reg.go:34" }], race: { victim, interlopers: [{ where: "example.com/demo/reg.TestX ./example.com/demo/reg/reg_test.go:21", who: ["G6"] }], resumes: null }, failSide: [], passSide: [], passStatus: "ok", passSig: "ok|" },
    { read: 6, why: "syscall", frames: [], race: { victim, interlopers: [{ where: "example.com/demo/reg.TestX ./example.com/demo/reg/reg_test.go:21", who: ["G6"] }], resumes: null }, failSide: [], passSide: [], passStatus: "ok", passSig: "ok|" },
  ] }));
  writeFileSync(join(E, "explain.txt"), "WHY seed 2 fails\n");
  const VF = join(root, ".exhumo", "verify-1"); mkdirSync(VF);
  writeFileSync(join(VF, "verify.json"), JSON.stringify({ tool: "exhumo", kind: "verify-fix", created: "2026-12-01T11:00:00Z", buggyInitrd: join(root, "b.cpio.gz"), fixedInitrd: join(root, "f.cpio.gz"), from: join(H, "results.jsonl"), verdict: "fixed", clock: "exhumo-clock-1", params, buggy: { failingSeeds: [2], failRate: 0.33 }, fixed: { runs: 6, failing: [] }, pAllPassByChance: 0.09 }));
  writeFileSync(join(H, "recording-2.json"), JSON.stringify({ format: "exhumo-recording/1", name: "reg.test", seed: 2, final: { hash: "bad000000002", status: "FAIL", sig: "FAIL|--- FAIL: TestX", Vend: 300 }, out: "x", frames: ["example.com/demo/reg.dial\t./example.com/demo/reg/reg.go:35", "runtime.gopark\t./runtime/proc.go:436"], stacks: [[1, 0]], probes: [{ V: 1, outLen: 0, n: 1, groups: [["waiting", "", 0, -1, 1, [7], 0]] }], source: { hunt: H, expect: "bad000000002" } }));

  // the runs verify-fix and certify make for their schedule probe (<out>/probe/<schedule>, <out>/buggy-probed) are not
  // hunts (0.5.0-rc.3): the Runs page counts failing seeds of real hunts only
  const probeRun = (d) => { mkdirSync(d, { recursive: true }); writeFileSync(join(d, "run.json"), JSON.stringify({ tool: "exhumo", created: "2026-12-01T11:00:00Z", initrd: join(root, "b.cpio.gz"), initrdSha: "abcdef123456", args: [], clock: "exhumo-clock-1", params, seeds: "1..2", label: "b" }));
    writeFileSync(join(d, "results.jsonl"), JSON.stringify({ seed: 1, clock: "exhumo-clock-1", status: "FAIL", match: true, hash: "bad000000001", exit: 256, tests: ["TestX"], secs: 1, vms: 1 }) + "\n"); };
  for (const d of ["probe/smp2", "probe/explore-pp", "buggy-probed"]) probeRun(join(VF, d));
  const CD = join(root, ".exhumo", "cert-1"); for (const d of ["probe/smp2", "buggy-probed", "buggy", "fixed"]) probeRun(join(CD, d));
  const ws = new Workspace(root);
  const ix = ws.scan();
  assert.deepEqual(ix.internal.map((h) => `${h.id} ${h.internal}`).sort(), [".exhumo/cert-1/buggy certify", ".exhumo/cert-1/buggy-probed certify", ".exhumo/cert-1/fixed certify", ".exhumo/cert-1/probe/smp2 certify",
    ".exhumo/verify-1/buggy-probed verify-fix", ".exhumo/verify-1/probe/explore-pp verify-fix", ".exhumo/verify-1/probe/smp2 verify-fix"]);
  ok("verify-fix and certify probe runs are listed apart (internal), not as hunts");
  { const app = readFileSync(new URL("../assets/ui/app.js", import.meta.url), "utf8");
    assert.match(app, /const failing = ix\.hunts\.filter\(\(h\) => h\.kind === "hunt"\)\.reduce/); ok("Runs page: failing seeds are counted over real hunts only"); }
  assert.equal(ix.hunts.length, 1); assert.deepEqual(ix.hunts[0].ribbon, [[1, "p"], [2, "f"], [3, "p"]]); assert.deepEqual(ix.hunts[0].tests, ["TestX"]);
  ok("scan finds the hunt, its seed ribbon in seed order and the failing tests");
  assert.equal(ix.explains[0].hunt, ".exhumo/flaky/example.com_demo_reg"); assert.equal(ix.explains[0].victim.file, "reg/reg.go"); assert.equal(ix.explains[0].victim.line, 35);
  ok("an explain report without source.json is linked to the hunt where its seed failed with its test; the root cause maps to the project file");
  assert.equal(ix.verifies[0].hunt, ".exhumo/flaky/example.com_demo_reg"); assert.equal(ix.recordings[0].hunt, ".exhumo/flaky/example.com_demo_reg"); assert.equal(ix.recordings[0].sameAsHunt, true);
  ok("fix check and recording are linked to the hunt");
  const h = ws.hunt(".exhumo/flaky/example.com_demo_reg");
  assert.match(h.results[1].replay, /^exhumo replay \.exhumo\/flaky\/build\/reg\.test\.cpio\.gz --seed 2 --chaos 0\.05 --jump 4 --expect bad000000002 -- -test\.timeout 120s$/);
  assert.equal(h.results[1].explain, "exhumo explain --from .exhumo/flaky/example.com_demo_reg --seed 2"); assert.deepEqual(h.failing, [2]);
  ok("hunt detail: replay command through the CLI's own replayCommand, relative paths, explain/record commands for failing seeds");
  assert.throws(() => ws.abs("../../etc/passwd"), /outside/); assert.equal(ws.output(".exhumo/flaky/example.com_demo_reg", "../../x"), null);
  ok("ids cannot leave the project root");
  const lc = locateIn(ws.modules(), "pkg.F ./example.com/demo/reg/reg.go:12", root); assert.equal(lc.file, "reg/reg.go"); assert.equal(lc.line, 12); assert.equal(lc.fn, "pkg.F");
  assert.equal(locateIn(ws.modules(), "runtime.gopark ./runtime/proc.go:436", root).file, undefined);
  ok("locate: module path -> project file; runtime frames stay unmapped");
  assert.equal(pickRace({ essential: [{ race: { victim, interlopers: [] } }, { race: { victim, interlopers: [] } }] }).n, 2);
  ok("pickRace counts the essential jumps that agree");
  // the lost-update race of test/fixtures/agent/tinybank-12 (a real report): the victim is sampled in the test's loop,
  // the UI's root cause is the shared non-test code (bank.go:10), as in the agent format
  { const tb = join(root, "tinybank"); mkdirSync(join(tb, "bank"), { recursive: true }); writeFileSync(join(tb, "go.mod"), "module example.com/tinybank\n\ngo 1.22\n");
    writeFileSync(join(tb, "bank", "bank.go"), Array.from({ length: 12 }, (_, i) => `// line ${i + 1}`).join("\n")); writeFileSync(join(tb, "bank", "bank_test.go"), "// test\n");
    const TE = join(tb, ".exhumo", "explain-12"); mkdirSync(TE, { recursive: true });
    writeFileSync(join(TE, "report.json"), readFileSync(new URL("./fixtures/agent/tinybank-12.explain.json", import.meta.url), "utf8")); writeFileSync(join(TE, "explain.txt"), "WHY seed 12 fails\n");
    const s12 = new Workspace(tb).explainSummary(TE);
    assert.equal(s12.victim.file, "bank/bank.go"); assert.equal(s12.victim.line, 10); assert.equal(s12.victim.who, "G10"); assert.equal(s12.rootCause.basis, "shared"); assert.equal(s12.rootCause.uncertain, false);
    const V2 = { ...ws.verify(".exhumo/verify-1"), explain: s12 }; assert.match(proofHtml(V2), /G10<\/code> is preempted at <code>[^<]*Deposit<\/code> \(bank\.go:10\)/);
    ok("UI and proof page: the root cause of a lost update is bank.go:10, not the test's loop or assertion");
    // a race-detector verdict (0 essential jumps): the card names both goroutines, not "interrupted ... 0 jumps"
    const TR = join(tb, ".exhumo", "explain-race"); mkdirSync(TR, { recursive: true });
    writeFileSync(join(TR, "report.json"), readFileSync(new URL("./fixtures/agent/tinybank-race.explain.json", import.meta.url), "utf8"));
    const sr = new Workspace(tb).explainSummary(TR);
    assert.equal(sr.dataRace, true); assert.equal(sr.victim.who, "8"); assert.equal(sr.victim.otherWho, "9"); assert.equal(sr.victim.line, 10); assert.equal(sr.essential, 0);
    const app = readFileSync(new URL("../assets/ui/app.js", import.meta.url), "utf8");
    assert.match(app, /x\.dataRace \? `data race\$\{x\.victim\?\.who \? `: goroutines G/); assert.match(app, /x\.dataRace && !x\.essential \? "race detector"/);
    ok("race-detector explain card: data race, goroutines G8 and G9 at bank.go:10, no jump count"); }
  const V = ws.verify(".exhumo/verify-1"); const html = proofHtml(V);
  assert.ok(!html.includes(root) && !html.includes("/home/alice") && html.includes("&lt;path&gt;"), "no local paths on the proof page");
  assert.ok(html.includes("fixed: 0/1 same seeds fail")); assert.equal(redact("C:\\Users\\bob\\x.go"), "<path>");
  ok("proof page: verdict, redacted output tail, no absolute paths");
  const rec = ws.recording(".exhumo/flaky/example.com_demo_reg/recording-2.json"); assert.deepEqual(rec.local[0].slice(0, 2), ["reg/reg.go", 35]); assert.equal(rec.local[1], null);
  assert.equal(ws.recording(".exhumo/flaky/example.com_demo_reg/run.json"), null);
  ok("recording: frames mapped to project files; only recording-N.json files are served as recordings");
  const c = compact({ out: "a\r\nb", probes: [{ V: 1.23456, at: 1, outLen: 3, cur: { tid: 1, at: { fn: "f", file: "x.go", line: 1 } }, gs: [
    { goid: 1, status: "waiting", wait: "chan receive", oncpu: false, frames: [{ fn: "f", file: "x.go", line: 1 }], created: null },
    { goid: 2, status: "waiting", wait: "chan receive", oncpu: false, frames: [{ fn: "f", file: "x.go", line: 1 }], created: null },
    { goid: 3, status: "running", wait: "", oncpu: true, frames: [{ fn: "g", file: "y.go", line: 2 }], created: null }] }] });
  assert.equal(c.probes[0].groups.length, 2); assert.equal(c.probes[0].groups[0][6], 1); assert.deepEqual(c.probes[0].groups[1].slice(4, 6), [2, [1, 2]]); assert.equal(c.probes[0].outLen, 2); assert.equal(c.probes[0].V, 1.235);
  ok("record compaction: goroutines grouped, on-CPU group first, output offsets without \\r");

  // server: token, host check, read-only
  const ui = createUiServer({ root }); const { port, url } = await ui.listen(0);
  const get = (path, headers = {}) => fetch(`http://127.0.0.1:${port}${path}`, { headers, redirect: "manual" });
  assert.equal((await get("/api/index")).status, 403);
  const login = await get(new URL(url).pathname + new URL(url).search); assert.equal(login.status, 302);
  const cookie = login.headers.get("set-cookie").split(";")[0]; assert.match(login.headers.get("set-cookie"), /HttpOnly; SameSite=Strict/);
  const r = await get("/api/index", { cookie }); assert.equal(r.status, 200); assert.match(r.headers.get("content-security-policy"), /default-src 'none'/); assert.equal((await r.json()).hunts.length, 1);
  assert.equal((await get("/?t=wrong")).status, 403);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/index`, { method: "POST", headers: { cookie } })).status, 405);
  assert.equal((await get("/api/source?file=..%2F..%2Fetc%2Fpasswd&line=1", { cookie })).status, 403);
  assert.equal((await get("/api/source?file=go.sum&line=1", { cookie })).status, 404);
  const src = await (await get("/api/source?file=reg%2Freg.go&line=35", { cookie })).json(); assert.equal(src.lines[src.line - src.from], "// line 35");
  assert.equal((await get("/assets/..%2F..%2Fpackage.json", { cookie })).status, 404);
  assert.equal((await get("/assets/app.js", { cookie })).status, 200);
  const { request } = await import("node:http");
  const status = await new Promise((res) => { const q = request({ host: "127.0.0.1", port, path: "/api/index", headers: { host: `evil.example:${port}`, cookie } }, (s) => { s.resume(); res(s.statusCode); }); q.end(); });
  assert.equal(status, 421);
  await ui.close();
  ok("server: token cookie, wrong token 403, host check 421, GET only, source and assets confined to the project and the UI");
} finally { rmSync(root, { recursive: true, force: true }); }
console.log(`all ${n} ui tests passed`);
