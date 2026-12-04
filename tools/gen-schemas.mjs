// Generates exhumo's JSON Schemas (draft 2020-12) into <repo>/schemas/v1/. Run once; the JSON files are the source.
//   node tools/gen-schemas.mjs
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const OUT = join(process.argv[2] || fileURLToPath(new URL("..", import.meta.url)), "schemas", "v1");
mkdirSync(OUT, { recursive: true });
const ID = (n) => `https://schemas.exhumo.invalid/v1/${n}.schema.json`; // placeholder host: nothing is published
const C = (d) => ({ $ref: `common.schema.json#/$defs/${d}` });
const S = { type: "string" }, N = { type: "number" }, I = { type: "integer" }, B = { type: "boolean" };
const nul = (t) => ({ anyOf: [t, { type: "null" }] });
const arr = (t) => ({ type: "array", items: t });
const obj = (props, required = [], extra = true) => ({ type: "object", properties: props, required, additionalProperties: extra });
const envelope = (cmd) => ({ allOf: [C("envelope"), { properties: { schema: { const: `exhumo.${cmd}/1` }, command: { const: cmd } } }] });
const doc = (name, title, description, body) => ({ $schema: "https://json-schema.org/draft/2020-12/schema", $id: ID(name), title, description, ...body });
const files = {};

files.common = doc("common", "exhumo common definitions", "Shared definitions of the exhumo JSON documents (schema family exhumo.*/1).", {
  $defs: {
    hash12: { type: "string", pattern: "^[0-9a-f]{12}$", description: "fingerprint: first 12 hex digits of the SHA-256 of the full guest output" },
    sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
    seeds: arr(I),
    params: obj({ mode: { enum: ["boot", "fork"] }, at: nul(S), clock: { enum: ["exhumo-clock-1", "faithful", "explore", "exhumo-park-1", "exhumo-smp-1"] }, chaos: N, jump: N, step: N, jitter: N, mem: N, kenv: S, tmo: N, park: obj({ every: I, unit: { enum: ["reads"] } }, ["every", "unit"]), zeroFree: B },
      ["mode", "chaos", "jump"], true),
    envelope: obj({ schema: { type: "string", pattern: "^exhumo\\.[a-z-]+/1$", description: "schema of this document: exhumo.<command>/1 -> schemas/v1/<command>.schema.json" },
      ok: B, command: S, exitCode: I, exhumo: { type: "string", description: "exhumo version" }, error: S }, ["schema", "ok", "command", "exitCode", "exhumo"], true),
    status: { enum: ["ok", "FAIL", "TOUT"] },
    record: obj({ seed: I, rep: I, clock: S, status: C("status"), match: B, hash: C("hash12"), exit: nul(I), sig: nul(S), tests: arr(S), secs: N, cpu: N, vms: N, last: nul(S), output: S },
      ["seed", "status", "match", "hash"], true),
    step: obj({ read: I, tid: I, who: S, where: S, kind: { enum: ["run", "resume", "switched-out", "PREEMPTED"] }, jump: B }, ["read", "who", "where", "kind"], true),
    location: nul(obj({ fn: S, short: S, file: S, line: I, module: nul(S), dependency: B }, ["fn", "file", "line"], true)),
    rootCause: nul(obj({ kind: { enum: ["preemption", "crash-race", "data-race", "schedule-independent", "unlocated"] }, location: { $ref: "#/$defs/location" }, sentence: S, who: nul(S), how: S, support: S,
      callers: arr({ $ref: "#/$defs/location" }), others: arr({ type: "object" }), other: nul({ type: "object" }), crashStack: arr(S), otherOrderStack: arr(S), otherOrderDiffers: B, jump: I, passing: B,
      uncertain: { type: "boolean", description: "true: no location is named with confidence (location is null); candidates lists where to look" }, candidates: arr({ $ref: "#/$defs/location" }),
      basis: { enum: ["victim", "shared", "crash-stack", "race-detector", "none"], description: "victim: a goroutine is preempted in non-test code; shared: the non-test code the interrupted goroutine runs and other goroutines run meanwhile; race-detector: the accesses of a -race report" },
      victimAt: { $ref: "#/$defs/location" }, raceKey: S, access: nul({ type: "object" }), testCode: B, needsPreemption: B }, ["kind", "location"], true)),
    flakyTest: obj({ pkg: S, test: S, kind: { enum: ["flaky", "always-fails"] }, failSeeds: { $ref: "#/$defs/seeds" }, runs: I, rate: N, hash: { $ref: "#/$defs/hash12" }, replay: S, initrd: S, results: S, huntDir: S, assert: nul(S), sig: nul(S), baselineChaos0: { enum: ["fails", "passes"] } },
      ["pkg", "test", "kind", "failSeeds", "runs", "rate", "hash", "replay"], true),
  },
});

files["result-record"] = doc("result-record", "results.jsonl line", "One line of <hunt dir>/results.jsonl or replay.jsonl: the outcome of one seed.", C("record"));

files.run = doc("run", "run.json", "<hunt dir>/run.json: everything a replay needs (image, args, schedule parameters, engine).",
  obj({ tool: { const: "exhumo" }, version: { const: 1 }, created: S, initrd: S, initrdSha: { $ref: "common.schema.json#/$defs/hash12" }, goVersion: nul(S), args: arr(S), clock: S, params: C("params"), oracle: nul(arr(S)), match: nul(S), seeds: S, label: nul(S),
    target: nul(obj({ pkg: S, arg: S, tags: nul(S), dir: nul(S), test: B, go: S }, ["pkg"])), engine: nul({ type: "object" }) }, ["tool", "initrd", "args", "params"]));

const huntBody = { state: { enum: ["done", "running"] }, dir: S, results: S, runs: I, total: I, fail: I, matched: I, oracle: B, failRate: N,
  firstMatch: nul(obj({ seed: I, status: C("status"), hash: C("hash12"), sig: nul(S), tests: arr(S), output: S, replay: S }, ["seed", "status", "hash", "replay"])),
  matchSeeds: C("seeds"), failSeeds: C("seeds"), byTest: { type: "object", additionalProperties: C("seeds") }, bySignature: { type: "object", additionalProperties: C("seeds") },
  params: C("params"), clock: S, engineModel: nul(S), snapshot: nul(S), unkernel: nul(S), cpuSeconds: N, wallSeconds: N, errors: arr(S), warnings: arr(S),
  planned: I, completed: I, lost: C("seeds"), retried: C("seeds"), complete: B, stopped: B };
files.hunt = doc("hunt", "exhumo hunt --json", "Seed search result (also <hunt dir>/summary.json, without the envelope). exitCode 1 = a matching seed was found.",
  { allOf: [envelope("hunt"), obj(huntBody, ["runs", "total", "fail", "matched", "failRate", "firstMatch", "matchSeeds", "failSeeds", "params"])] });

const replayBody = { seed: I, status: C("status"), match: B, hash: C("hash12"), expected: nul(C("hash12")), hashMatches: nul(B), reps: I, repsIdentical: B, tests: arr(S), sig: nul(S), exit: nul(I), output: S, outputFile: S, clock: S, params: C("params"), args: arr(S) };
files.replay = doc("replay", "exhumo replay --json", "Deterministic replay of one seed. exitCode 0 ok, 1 the run failed, 2 hash differs from --expect or repetitions differ.",
  { allOf: [envelope("replay"), obj(replayBody, ["seed", "status", "hash", "reps", "repsIdentical", "params", "args"])] });

const essential = obj({ read: I, why: S, tid: nul(I), comm: nul(S), outLines: nul(I), frames: arr(obj({ a: S, fn: S, fl: S, s: S }, ["fn"])), passStatus: S, passHash: S, passSig: S, afterLine: S, divergeAt: nul(I),
  race: nul(obj({ victim: obj({ who: S, where: S, how: S, read: I }, ["who", "where", "how"]), interlopers: arr(obj({ where: S, who: arr(S) }, ["where", "who"])), resumes: nul(C("step")) }, ["victim", "interlopers"])),
  failSide: arr(C("step")), passSide: arr(C("step")), outDiff: obj({ common: I, fail: arr(S), pass: arr(S) }, ["common", "fail", "pass"]), endFail: arr(C("step")), endPass: arr(C("step")), crashFail: arr(S), crashPass: arr(S) }, ["read", "passStatus", "race"]);
const reportBody = { ok: B, seed: I, sig: S, hash: C("hash12"), budgetHit: B, jumpsBefore: I, prefix: I, fixed: I, fixedUntil: nul(I), jumpsAfter: I, min: arr(I), essential: arr(essential), runs: I, secs: N, needsPreemption: B,
  text: S, reportFile: S, textFile: S, rootCause: C("rootCause"),
  dataRace: arr(obj({ accesses: arr(obj({ kind: S, goroutine: { type: ["string", "integer"] }, frames: arr(obj({ fn: S, fl: nul(S) }, ["fn"])) }, ["kind", "frames"])) }, ["accesses"])), dataRaceLines: arr(S), run: obj({ initrd: S, args: arr(S), params: { type: "object" } }, ["initrd"]), reason: S, status: S };
files["explain-report"] = doc("explain-report", "explain report.json", "<explain dir>/report.json: the explanation of one failing seed.",
  { anyOf: [obj(reportBody, ["seed", "sig", "runs"]), obj({ ok: { const: false }, reason: S, seed: I, hash: S, status: S }, ["ok", "seed"])] });
files.explain = doc("explain", "exhumo explain --json", "Why a seed fails. ok=false (exitCode 2): the seed does not fail. needsPreemption=false: it fails without any clock jump (not a race).",
  { allOf: [envelope("explain"), { anyOf: [obj(reportBody, ["seed", "sig", "runs", "hash"]), obj({ ok: { const: false }, reason: S, seed: I, hash: S, status: S }, ["seed"])] }] });

const verifyBody = { verdict: { enum: ["fixed", "not-fixed", "inconclusive"] }, reason: S, incomplete: B, planned: I, completed: I, lost: C("seeds"), errors: arr(S), clock: S, params: C("params"),
  buggy: obj({ given: B, from: S, runs: I, matched: I, failRate: nul(N), results: S, failingSeeds: C("seeds") }, [], true),
  fixed: obj({ runs: I, planned: I, lost: C("seeds"), failing: C("seeds"), results: S, failingDetail: arr(obj({ seed: I, status: C("status"), tests: arr(S), sig: nul(S), replay: S }, ["seed", "replay"])) }, ["runs", "failing"]),
  pAllPassByChance: nul({ type: "number", minimum: 0, maximum: 1 }), note: S, warning: S };
files["verify-fix"] = doc("verify-fix", "exhumo verify-fix --json", "Fix check: buggy-failing seeds plus fresh ones on the fixed build. exitCode 0 fixed, 1 not fixed, 2 inconclusive. pAllPassByChance: P(all runs pass by luck if the bug were still there at the buggy failure rate).",
  { allOf: [envelope("verify-fix"), obj(verifyBody, ["verdict"]), { if: { properties: { verdict: { const: "inconclusive" } } }, then: { required: ["reason"] }, else: { required: ["fixed", "buggy", "pAllPassByChance"] } }] });
files["verify-record"] = doc("verify-record", "verify.json", "<verify dir>/verify.json (when written): the verify-fix result plus its inputs.",
  obj({ ...verifyBody, tool: { const: "exhumo" }, kind: { const: "verify-fix" }, created: S, buggyInitrd: S, fixedInitrd: S, args: arr(S), others: I, from: nul(S) }, ["verdict", "buggyInitrd", "fixedInitrd"]));

files.flaky = doc("flaky", "exhumo flaky --json", "Flaky-test report for `go test` packages (also <out>/flaky.json, without the envelope). exitCode 1 = at least one failing test.",
  { allOf: [envelope("flaky"), obj({ seeds: S, clock: S, testArgs: arr(S), tags: nul(S), packages: arr(obj({ pkg: S, initrd: S, runs: I, fail: I, results: S, tests: arr(C("flakyTest")), error: S }, ["pkg"])),
    flaky: arr(C("flakyTest")), broken: arr(C("flakyTest")), summaryMarkdown: S }, ["seeds", "testArgs", "packages", "flaky", "broken"])] });

files.build = doc("build", "exhumo build --json", "Build result: the initrd to pass to hunt/replay/verify-fix.",
  { allOf: [envelope("build"), { anyOf: [obj({ kind: { enum: ["go", "binary", "initrd"] }, pkg: S, binary: S, initrd: S, next: S }, ["kind", "initrd"]), obj({ ok: { const: false }, error: S }, ["error"])] }] });
files.doctor = doc("doctor", "exhumo doctor --json", "Environment checks. ok: true pass, false problem, null optional tool missing.",
  { allOf: [envelope("doctor"), obj({ checks: arr(obj({ name: S, ok: nul(B), detail: S }, ["name", "ok", "detail"])) }, ["checks"])] });
files.gallery = doc("gallery", "exhumo gallery --json", "gallery list | replay <case> | verify. For `gallery replay`, `command` is the replay command line (it replaces the envelope's command name).",
  { allOf: [{ allOf: [C("envelope")], properties: { schema: { const: "exhumo.gallery/1" } } }, { anyOf: [
    obj({ cases: arr(obj({ case: S, issue: S, crash: S, seed: I, hash: C("hash12"), buggyImage: S, fixedImage: S }, ["case", "seed", "hash"])) }, ["cases"]),
    obj({ ...replayBody, case: S, expectedStatus: S, command: S }, ["seed", "status", "hash", "case", "command"]),
    obj({ entries: arr(obj({ case: S, which: { enum: ["buggy", "fixed"] }, state: S, hash: S, expected: S, status: S }, ["case", "which", "state"])) }, ["entries"]),
  ] }] });
files.atlas = doc("atlas", "exhumo atlas --json", "atlas lookup (exitCode 0 known family, 1 new family) or atlas stats.",
  { allOf: [envelope("atlas"), { anyOf: [
    obj({ query: obj({ lang: nul(S), kind: nul(S), msgClass: nul(S), frames: arr(S) }, []), verdict: { enum: ["known family", "new family (related to known families)", "new family"] }, ms: N,
      matches: arr(obj({ id: S, score: N, title: S, visibility: S, status: nul(S), library: nul({ type: "object" }), issue: nul({ type: "object" }), replay: nul(obj({ image: S, digest: S, seed: I, args: arr(S), hash: S, clock: S }, [])), fixCheck: nul({ type: "object" }), siblings: nul(arr({ type: "object" })), prior: nul({ type: "object" }), parts: { type: "object" } }, ["id", "score", "title"])) }, ["verdict", "matches"]),
    obj({ dirs: arr(S), families: I, signatures: I, obs: I }, ["families"]),
    obj({ error: S }, ["error"]),
  ] }] });
files.init = doc("init", "exhumo init --agents --json", "Files written (or left unchanged) by `exhumo init --agents [--mcp]`.",
  { allOf: [envelope("init"), obj({ root: S, blockVersion: I, files: arr(obj({ file: S, action: S }, ["file", "action"])), mcp: { type: "object" } }, ["files"])] });
files.error = doc("error", "exhumo error document", "Printed instead of the command's document when a command fails before producing a result (exitCode 3; 5 with imageDoesNotStart, reason and hint when the image's program never starts; 64 with notMain and hint when build is given a package that is not main without --test).",
  { allOf: [C("envelope"), obj({ schema: { const: "exhumo.error/1" }, ok: { const: false }, error: S }, ["error"])] });

const bundleTest = obj({ pkg: S, test: S, found: B, args: arr(S), seeds: S, runs: I, params: C("params"), goVersion: S, image: S, initrdSha256: C("sha256"), cpuSeconds: N, seed: I, hash: C("hash12"), sig: nul(S),
  failSeeds: C("seeds"), failRate: N, reps: I, repsIdentical: B, pointer: nul({ type: "object" }), outputTail: S, dir: S, replayCmd: S, replayOneLine: S, replayFromSource: S, replayPublic: S, wallSeconds: N }, ["pkg", "test", "found", "runs", "params", "image", "initrdSha256"]);
files["proof-bundle"] = doc("proof-bundle", "CI proof bundle manifest.json", "manifest.json of a proof bundle written by the CI action (lib/repro.mjs repro). files: sha256 of every bundle file that a verifier checks.",
  obj({ schema: { enum: ["exhumo-proof/1"] }, created: S, ci: obj({ repo: S, sha: S, runId: S, attempt: S, artifact: S }, ["repo", "sha", "runId", "artifact"]), engine: { type: "object" },
    meter: obj({ seeds: I, cpuSeconds: N, seedMinutes: N }, []), tests: arr(bundleTest), files: { type: "object", additionalProperties: C("sha256") }, bundleId: { type: "string", pattern: "^[0-9a-f]{16}$" }, uri: { type: "string", pattern: "^exhumo://" } },
    ["schema", "created", "ci", "tests", "files", "bundleId"]));
files["proof-verify"] = doc("proof-verify", "CI fix check verify.json", "verify.json written by the CI action (lib/repro.mjs verify) on a fix commit.",
  obj({ schema: { enum: ["exhumo-verify/1"] }, created: S, sha: S, artifact: S, from: obj({ bundleId: S, sha: S, runId: S }, ["bundleId"]),
    tests: arr(obj({ pkg: S, test: S, verdict: { enum: ["fixed", "not-fixed", "inconclusive", "unchanged"] }, reason: nul(S), fromSha: S, sameSeeds: C("seeds"), imageChanged: B, sameFail: I, sameN: I, freshFail: I, freshN: I, pLuck: nul(N), newSeed: nul(I), newReplay: nul(S) }, ["pkg", "test", "verdict"])),
    meter: { type: "object" } }, ["schema", "sha", "from", "tests"]));
files["comment-data"] = doc("comment-data", "machine-readable PR/issue comment block", "JSON inside the hidden `<!-- exhumo-data:v1 ... -->` HTML comment of every PR/issue comment the CI action writes. '<', '>' and '&' are \\u-escaped (they only occur inside JSON strings) so the JSON can never end the HTML comment.",
  obj({ schema: { const: "exhumo-comment/1" }, kind: { enum: ["repro", "verify"] }, tool: obj({ name: { const: "exhumo" }, version: S, unkernel: nul(S), clock: nul(S) }, ["name", "version"]),
    ci: obj({ repo: S, sha: S, runId: S, artifact: S }, []), bundle: obj({ id: nul(S), uri: S, fetch: S, download: S }, ["uri", "fetch"]),
    tests: arr(obj({ pkg: S, test: S, verdict: { enum: ["reproduced", "not-reproduced", "fixed", "not-fixed", "inconclusive", "unchanged"] }, seed: nul(I), fingerprint: nul(C("hash12")), imageSha256: nul(C("sha256")),
      params: nul(C("params")), args: arr(S), replay: nul(S), rootCause: nul(obj({ file: S, line: I, function: S }, ["file", "line"])), failSeeds: nul(I), runs: nul(I), pLuck: nul(N), same: nul(S), fresh: nul(S) }, ["pkg", "test", "verdict"])),
    untrusted: arr(S) }, ["schema", "kind", "tool", "bundle", "tests"]));

files.report = doc("report", "exhumo report --json (proof bundle)", "exhumo report on a result directory prints that result's own document (schema exhumo.<command>/1); on a CI proof bundle or an exhumo:// reference it prints this document. exitCode 2 = a bundle file does not match its sha256.",
  { allOf: [envelope("report"), obj({ source: S, bundleDir: S, bundleId: nul(S), test: nul(S), tampered: arr(S), manifest: { $ref: "proof-bundle.schema.json" } }, ["source", "bundleDir", "tampered", "manifest"])] });
for (const [n, s] of Object.entries(files)) writeFileSync(join(OUT, `${n}.schema.json`), JSON.stringify(s, null, 2) + "\n");
console.log(Object.keys(files).length, "schemas ->", OUT);
