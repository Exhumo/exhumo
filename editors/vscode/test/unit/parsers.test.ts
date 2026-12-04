import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import { parseResults, failingSeeds, firstFailureOf, locate, explainFindings, findGoTests, moduleOf, parseVerify, verifyLabel, pickRace } from "../../src/parsers";
import { ExhumoData } from "../../src/data";

const FIX = path.join(__dirname, "..", "..", "..", "test", "fixtures", "flaky-demo");
const HUNT = path.join(FIX, ".exhumo", "flaky", "example.com_flaky-demo_registry");

test("results.jsonl: every seed, failing seeds in order, the failing test", () => {
  const { results, errors } = parseResults(fs.readFileSync(path.join(HUNT, "results.jsonl"), "utf8"));
  assert.equal(errors.length, 0); assert.equal(results.length, 10);
  assert.deepEqual(failingSeeds(results).map((r) => [r.seed, r.hash]), [[2, "6514aa287864"], [4, "3cb8537c3442"]]);
  assert.equal(firstFailureOf(results, "TestGetDialsOnce")?.seed, 2); assert.equal(firstFailureOf(results, "TestPut"), undefined);
});

test("results.jsonl: header/end lines skipped, bad lines reported, missing clock and match handled", () => {
  const t = ['{"hdr":1}', '{"seed":3,"status":"FAIL","hash":"aa"}', "not json", "", '{"seed":1,"status":"ok","hash":"bb","match":false}', '{"end":1}'].join("\r\n");
  const { results, errors } = parseResults(t);
  assert.deepEqual(errors, ["line 3: not JSON"]); assert.equal(results.length, 2);
  assert.equal(results[0].clock, "exhumo-clock-1"); assert.equal(results[0].match, true); assert.deepEqual(results[0].tests, []);
  assert.deepEqual(failingSeeds(results).map((r) => r.seed), [3]);
});

const mods = [{ module: "example.com/flaky-demo", dir: FIX }];
const loc = (w: string) => locate(w, mods, path.join, (p) => fs.existsSync(p));

test("locate: module import path -> file in the workspace; runtime and unknown frames stay unmapped", () => {
  const l = loc("example.com/flaky-demo/registry.dial ./example.com/flaky-demo/registry/registry.go:35")!;
  assert.equal(l.file, path.join(FIX, "registry", "registry.go")); assert.equal(l.line, 35); assert.equal(l.fn, "example.com/flaky-demo/registry.dial");
  assert.equal(loc("runtime.gopark ./runtime/proc.go:436")!.file, undefined);
  assert.equal(loc("example.com/flaky-demo/nope/x.go:3")!.file, undefined);
  assert.equal(loc("garbage"), null);
});

test("explain report -> root cause, interfering goroutines and essential preemption sites on project lines", () => {
  const report = JSON.parse(fs.readFileSync(path.join(FIX, ".exhumo", "explain-2", "report.json"), "utf8"));
  assert.equal(pickRace(report)!.n, 6);
  const f = explainFindings(report, loc);
  const root = f.filter((x) => x.kind === "root-cause");
  assert.equal(root.length, 1);
  assert.equal(root[0].file, path.join(FIX, "registry", "registry.go")); assert.equal(root[0].line, 35); assert.equal(root[0].seed, 2);
  assert.match(root[0].message, /G33 is switched out here.*G6 run registry\.TestGetDialsOnce/);
  assert.match(root[0].hint, /seed 2: G33 switched out here/);
  const inter = f.filter((x) => x.kind === "interloper");
  assert.deepEqual(inter.map((x) => [path.basename(x.file), x.line]), [["registry_test.go", 21]]); // main.main (_testmain.go) is not in the project
  const pre = f.filter((x) => x.kind === "preemption");
  assert.deepEqual(pre.map((x) => [path.basename(x.file), x.line, x.read]), [["registry.go", 34, 1137]]);
  for (const x of f) assert.ok(fs.existsSync(x.file));
});

test("explain report of a plain bug (no race) gives no findings; duplicates are merged", () => {
  assert.deepEqual(explainFindings({ seed: 1, sig: "FAIL|x", needsPreemption: false }, loc), []);
  const e = { read: 1, frames: [{ fn: "example.com/flaky-demo/registry.dial", fl: "./example.com/flaky-demo/registry/registry.go:34" }], passStatus: "ok", why: "syscall" };
  assert.equal(explainFindings({ seed: 1, sig: "", essential: [e, { ...e }] }, loc).filter((x) => x.kind === "preemption").length, 1);
});

test("Go test functions: TestXxx(t *testing.T) only", () => {
  const src = ["package p", "func TestA(t *testing.T) {", "func TestB_c(tt *testing.T){", "func Testlower(t *testing.T) {}", "func BenchmarkX(b *testing.B) {}", "  func TestIndented(t *testing.T) {}", "func TestM(m *testing.M) {}", "func Test(t *testing.T) {}"].join("\n");
  assert.deepEqual(findGoTests(src), [{ name: "TestA", line: 1 }, { name: "TestB_c", line: 2 }, { name: "Test", line: 7 }]);
  assert.equal(findGoTests(fs.readFileSync(path.join(FIX, "registry", "registry_test.go"), "utf8")).length, 2);
});

test("go.mod and verify.json", () => {
  assert.equal(moduleOf("// x\nmodule example.com/m\n\ngo 1.22\n"), "example.com/m"); assert.equal(moduleOf('module "a/b"'), "a/b"); assert.equal(moduleOf("go 1.22"), null);
  const v = parseVerify(fs.readFileSync(path.join(FIX, ".exhumo", "verify-1", "verify.json"), "utf8"))!;
  assert.equal(v.verdict, "fixed"); assert.equal(v.fixedRuns, 10); assert.deepEqual(v.buggyFailing, [2, 4]);
  assert.equal(verifyLabel(v), "$(pass) Exhumo: fixed, 0/10 fail");
  assert.equal(verifyLabel({ ...v, verdict: "not-fixed", fixedFailing: [3] }), "$(error) Exhumo: NOT fixed, 1/10 fail");
  assert.equal(parseVerify("{}"), null); assert.equal(parseVerify("nope"), null);
});

test("workspace data: hunts, explain linked to its hunt, recording, verify, modules", () => {
  const d = new ExhumoData([FIX]).load();
  assert.equal(d.hunts.length, 1); assert.equal(d.modules[0].module, "example.com/flaky-demo");
  const f = d.failingHunt("TestGetDialsOnce")!; assert.equal(f.seed.seed, 2); assert.equal(f.seed.hash, "6514aa287864");
  assert.equal(d.failingHunt("TestPut"), null);
  assert.ok(d.explainFor(f.hunt, 2)); assert.equal(d.explainFor(f.hunt, 4), null);
  assert.equal(d.recordingFor(f.hunt, 2)!.hash, "6514aa287864");
  assert.equal(d.verifies[0].v.verdict, "fixed");
  assert.equal(d.moduleOfFile(path.join(FIX, "registry", "registry_test.go"))!.dir, FIX);
});
