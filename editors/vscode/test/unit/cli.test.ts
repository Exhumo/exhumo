import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as C from "../../src/cli";

const S: C.Settings = { cliPath: "exhumo", nodePath: "node", clock: "exhumo-clock-1", seeds: "1..20", verifyOthers: 20 };

test("CLI invocation: a command on the PATH, or bin/exhumo.mjs run with the configured Node", () => {
  assert.deepEqual(C.cli(S, ["doctor"]), { command: "exhumo", args: ["doctor"] });
  assert.deepEqual(C.cli({ ...S, cliPath: "C:\\tools\\exhumo\\bin\\exhumo.mjs", nodePath: "C:\\node24\\node.exe" }, ["doctor"]), { command: "C:\\node24\\node.exe", args: ["C:\\tools\\exhumo\\bin\\exhumo.mjs", "doctor"] });
  assert.deepEqual(C.cli({ ...S, cliPath: "" }, []), { command: "exhumo", args: [] });
});

test("hunt: one test, its package, the seeds budget and clock, its own work dir; args are never shell-joined", () => {
  assert.deepEqual(C.huntArgs(S, "TestGetDialsOnce", "./registry"), ["flaky", "--seeds", "1..20", "--clock", "exhumo-clock-1", "-o", ".exhumo/vscode/TestGetDialsOnce", "--", "go", "test", "-run", "^TestGetDialsOnce$", "./registry"]);
  assert.throws(() => C.huntArgs({ ...S, seeds: "1..20; rm -rf /" }, "TestX", "."), /exhumo\.seeds/);
  assert.equal(C.validSeeds("1,5..9,12"), "1,5..9,12");
});

test("package argument from the module dir (POSIX and Windows separators)", () => {
  assert.equal(C.goPkgArg("/w/mod", "/w/mod"), ".");
  assert.equal(C.goPkgArg("/w/mod", "/w/mod/a/b"), "./a/b");
  assert.equal(C.goPkgArg("C:\\w\\mod", "C:\\w\\mod\\reg", "\\"), "./reg");
  assert.throws(() => C.goPkgArg("/w/mod", "/w/other"), /not inside/);
});

test("replay, explain, record, build and verify-fix arguments", () => {
  assert.deepEqual(C.replayArgs(".exhumo/flaky/p", 2, "6514aa287864"), ["replay", "--from", ".exhumo/flaky/p", "--seed", "2", "--expect", "6514aa287864"]);
  assert.deepEqual(C.explainArgs("h", 4), ["explain", "--from", "h", "--seed", "4"]);
  assert.deepEqual(C.recordArgs("h", 4), ["record", "--from", "h", "--seed", "4"]);
  assert.deepEqual(C.buildArgs("./registry", "/tmp/f"), ["build", "./registry", "--test", "-o", "/tmp/f"]);
  assert.deepEqual(C.verifyArgs({ ...S, verifyOthers: 7.9 }, "b.cpio.gz", "f.cpio.gz", "h", "o", ["-test.timeout", "120s"]), ["verify-fix", "b.cpio.gz", "f.cpio.gz", "--from", "h/results.jsonl", "--others", "7", "-o", "o", "--", "-test.timeout", "120s"]);
});
