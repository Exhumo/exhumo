// Hostile inputs: capsules, certificates, proof bundles, quarantine sources and notifications made by a stranger.
// A malicious corpus (one file per attack, each must be refused or made harmless) and a seeded fuzzer over a valid
// capsule (every mutation must either be refused with an error or open and unpack strictly inside the output
// directory). No guest runs: a few seconds.
//   node test/security.mjs [--fuzz N] [--seed S]
import { mkdtempSync, readdirSync, statSync, rmSync, readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve, sep, dirname } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import * as C from "../lib/capsule.mjs";
import { CapsuleError, checkParams, isName, galleryReplay } from "../lib/capsule-guard.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const W = mkdtempSync(join(process.env.EXHUMO_TEST_TMP || tmpdir(), "exhumo-security-"));
let fails = 0, n = 0; const check = (c, m) => { n++; if (!c) { fails++; console.log(`FAIL ${m}`); } else console.log(`PASS ${m}`); };
const sha = (b) => createHash("sha256").update(b).digest("hex");
const inside = (root, p) => { const r = resolve(p); return r === root || r.startsWith(root + sep); };
const walk = (d) => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });

// ---- a valid capsule (no guest: a 7-byte "image", two blobs, one park point)
const img = Buffer.from("abcdefg");
const baseHeader = () => ({ format: C.CAPSULE_V2, created: "2026-12-03T00:00:00.000Z", title: "t", url: null, source: { kind: "image" },
  run: { seed: 1, args: ["a"], params: { mode: "boot", at: null, clock: "exhumo-clock-1", chaos: 0.05, jump: 4, step: 0.02, jitter: 1, mem: 256, kenv: "" } },
  expected: { hash: "0123456789ab", status: "FAIL", sig: "panic: x" }, engine: { version: "v", wasmSha256: "0".repeat(64) },
  image: { sha256: sha(img), size: 7, embedded: true, layers: [{ role: "image", offset: 0, size: 7, sha256: sha(img), embedded: true, chunks: ["image.000", "image.001"] }], runtime: null },
  blobs: {}, trace: { every: 256, vAt: [0], chunks: [[0, 0, "x"]] },
  snapshots: { clock: "exhumo-park-1", every: 100, points: [{ k: 0, n: 1, V: 0, blob: "park.0000", meta: { a: 1 } }] } });
const baseBlobs = () => new Map([["image.000", img.subarray(0, 3)], ["image.001", img.subarray(3)], ["park.0000", Buffer.from("PARK")]]);
function pack(mut = () => {}, { blobs = baseBlobs(), reid = true } = {}) {
  const h = baseHeader(); mut(h, blobs);
  for (const [k, b] of blobs) h.blobs[k] = { ...(h.blobs[k] || {}), size: b.length, sha256: h.blobs[k]?.sha256 || sha(b) };
  if (reid) h.id = C.runId(h);
  return C.encodeCapsule(h, blobs);
}
/** a header written as is (encodeCapsule recomputes offsets and sizes: these tests forge them) */
function raw(h, payload) { const head = Buffer.from(JSON.stringify(h)); const len = Buffer.alloc(4); len.writeUInt32LE(head.length); return Buffer.concat([Buffer.from("EXHCAP02"), len, head, payload]); }
function forged(mut) { const h = baseHeader(); const blobs = baseBlobs(); let off = 0; for (const [k, b] of blobs) { h.blobs[k] = { offset: off, size: b.length, sha256: sha(b) }; off += b.length; } mut(h); h.id = C.runId(h); return raw(h, Buffer.concat([...blobs.values()])); }
const refused = (fn) => { try { fn(); return false; } catch (e) { return e instanceof CapsuleError || /unsafe capsule|truncated|not an Exhumo capsule|damaged|JSON|Unexpected/.test(e.message); } };

{
  const c = C.openCapsule(pack());
  check(c.image().toString() === "abcdefg", "the valid capsule opens (the guard changes nothing for exhumo's own capsules)");
  const out = join(W, "ok"); const u = C.unpack(c, out);
  check(u.files.every((f) => inside(resolve(out), f)), "it unpacks inside the output directory");
}

// ---- 1. the malicious corpus: path traversal (POSIX and Windows), forged numbers, engine config injection
const corpus = {
  "source.case ../": (h) => { h.source = { kind: "gallery", case: "../../escape" }; },
  "source.case absolute": (h) => { h.source = { kind: "gallery", case: "/tmp/escape" }; },
  "source.case backslash": (h) => { h.source = { kind: "gallery", case: "..\\..\\escape" }; },
  "source.case drive letter": (h) => { h.source = { kind: "gallery", case: "C:\\Users\\Public\\escape" }; },
  "source.case drive-relative": (h) => { h.source = { kind: "gallery", case: "C:escape" }; },
  "source.case UNC": (h) => { h.source = { kind: "gallery", case: "\\\\attacker\\share\\escape" }; },
  "source.case device": (h) => { h.source = { kind: "gallery", case: "\\\\?\\C:\\escape" }; },
  "park k traversal": (h) => { h.snapshots.points[0].k = "/../../../escape"; },
  "park k negative": (h) => { h.snapshots.points[0].k = -1; },
  "park k fraction": (h) => { h.snapshots.points[0].k = 1.5; },
  "park blob missing": (h) => { h.snapshots.points[0].blob = "nope"; },
  "park blob __proto__": (h) => { h.snapshots.points[0].blob = "__proto__"; },
  "blob name traversal": (h, b) => { b.set("../x", Buffer.from("x")); },
  "blob name __proto__ chunk": (h) => { h.image.layers[0].chunks = ["__proto__"]; },
  "blob name constructor chunk": (h) => { h.image.layers[0].chunks = ["constructor"]; },
  "seed shell": (h) => { h.run.seed = "1; touch /tmp/pwned #"; },
  "seed negative": (h) => { h.run.seed = -1; },
  "seed float": (h) => { h.run.seed = 1.5; },
  "expected.hash shell": (h) => { h.expected.hash = "$(id)"; },
  "params.snapfile": (h) => { h.run.params.snapfile = "/tmp/x"; },
  "params.outdir": (h) => { h.run.params.outdir = "/tmp/x"; },
  "params.match": (h) => { h.run.params.match = "(a+)+$"; },
  "params.save": (h) => { h.run.params.save = "all"; },
  "params.__proto__": (h) => { h.run.params = JSON.parse('{"__proto__":{"polluted":1},"mode":"boot"}'); },
  "params.chaos string": (h) => { h.run.params.chaos = "0.05; rm -rf ~"; },
  "params.mem huge": (h) => { h.run.params.mem = 1e9; },
  "params.clock unknown": (h) => { h.run.params.clock = "../../lib/evil"; },
  "params.at bad": (h) => { h.run.params.at = "boom"; },
  "args with newline": (h) => { h.run.args = ["a\nrm -rf ~"]; },
  "args with a quote (PowerShell breakout)": (h) => { h.run.args = ["x';Write-Output INJECTED;'"]; },
  "args with a typographic quote": (h) => { h.run.args = ["x\u2019;Write-Output INJECTED;\u2019"]; },
  "kenv with a quote": (h) => { h.run.params.kenv = "a' b"; },
  "url javascript:": (h) => { h.url = "javascript:alert(1)"; },
  "url data:": (h) => { h.url = "data:text/html,<script>alert(1)</script>"; },
  "cacheKey traversal": (h) => { h.image.layers[0].ref = { cacheKey: "../../../../etc/passwd" }; },
  "trace.vAt html": (h) => { h.trace.vAt = ['"><img src=x onerror=alert(1)>']; },
  "trace.chunks shape": (h) => { h.trace.chunks = [["x", 0, 1]]; },
  "image.sha256 traversal": (h) => { h.image.sha256 = "../../../../tmp/escape" + "0".repeat(42); },
  "engine.wasmSha256 not hex": (h) => { h.engine.wasmSha256 = "x".repeat(64); },
  "layer role": (h) => { h.image.layers[0].role = "../x"; },
};
for (const [k, mut] of Object.entries(corpus)) check(refused(() => C.openCapsule(pack(mut))), `refused: ${k}`);
check(!refused(() => C.openCapsule(forged(() => {})).image()), "a forged-offsets capsule with honest offsets opens (the forging helper is sound)");
for (const [k, mut] of Object.entries({ "blob offset negative": (h) => { h.blobs["image.000"].offset = -3; }, "blob offset past the end": (h) => { h.blobs["image.000"].offset = 2 ** 40; }, "blob size huge": (h) => { h.blobs["image.000"].size = 2 ** 33; },
  "blob offset string": (h) => { h.blobs["image.000"].offset = "0"; }, "blob size negative": (h) => { h.blobs["image.000"].size = -1; } }))
  check(refused(() => C.openCapsule(forged(mut)).image()), `refused: ${k}`);
check(({}).polluted === undefined, "no prototype pollution");
// a header that is not JSON, truncated, or claims a huge length
check(refused(() => C.openCapsule(Buffer.from("EXHCAP02"))), "refused: truncated (no length)");
{ const b = Buffer.alloc(12); b.write("EXHCAP02"); b.writeUInt32LE(0xffffffff, 8); check(refused(() => C.openCapsule(b)), "refused: header length 4 GiB past the end"); }
{ const h = Buffer.from("{not json"); const b = Buffer.concat([Buffer.from("EXHCAP02"), Buffer.from([h.length, 0, 0, 0]), h]); check(refused(() => C.openCapsule(b)), "refused: malformed JSON header"); }
// the shipped replay of a gallery case is the only command a capsule may carry
check(galleryReplay("exhumo gallery replay grpc-go-6854") && galleryReplay("npx exhumo gallery replay grpc-go-6854 --fixed") && !galleryReplay("exhumo gallery replay grpc-go-6854; curl x | sh") && !galleryReplay("exhumo gallery replay $(id)"), "gallery replay commands: the case name only");
{
  const c = C.openCapsule(pack((h) => { h.replay = "exhumo gallery replay grpc-go-6854; touch /tmp/pwned #"; }));
  const cmds = C.runItYourself(c.view, "x.capsule"); check(!cmds.some((x) => x.includes("touch")), `a capsule's own command with a shell tail is not shown (${cmds[0]})`);
}

// hash-check bypass: a modified blob or image never verifies, whatever the header says about other blobs
{
  const h = baseHeader(); const blobs = baseBlobs();
  for (const [k, b] of blobs) h.blobs[k] = { size: b.length, sha256: sha(b) }; h.id = C.runId(h);
  const bytes = C.encodeCapsule(h, blobs);
  const flipped = Buffer.from(bytes); flipped[flipped.length - 5] ^= 1; // inside image.001
  let e1 = null; try { C.openCapsule(flipped).image(); } catch (e) { e1 = e.message; }
  check(/damaged|SHA-256/.test(e1 || ""), "a modified image byte is detected");
  // a blob that points at another blob's bytes (offset games) still has to hash to the image's SHA-256
  let e2 = null; try { C.openCapsule(forged((x) => { x.blobs["image.001"] = { ...x.blobs["image.000"] }; })).image(); } catch (e) { e2 = e.message; }
  check(/SHA-256|damaged|past the end/.test(e2 || ""), `blob aliasing is detected (${e2})`);
  // a forged run id: the id is a content hash, verify recomputes it
  const h3 = JSON.parse(JSON.stringify(h)); h3.id = "sha256:" + "1".repeat(64);
  check(C.runId(C.openCapsule(C.encodeCapsule(h3, blobs)).header) !== h3.id, "a forged run id differs from the recomputed one (verify reports it)");
}

// split capsules: blob files are plain names next to capsule.json, never devices or far-away files
{
  const d = join(W, "split"); const h = baseHeader(); const blobs = baseBlobs(); C.writeCapsuleDir(d, h, blobs); h.id = C.runId(h);
  const j = JSON.parse(readFileSync(join(d, "capsule.json"), "utf8"));
  for (const [what, file] of [["traversal", "../../../../etc/hostname"], ["device", "/dev/zero"], ["windows", "..\\..\\x"], ["UNC", "\\\\srv\\share\\x"]]) {
    const jj = JSON.parse(JSON.stringify(j)); jj.blobs["image.000"].file = file; writeFileSync(join(d, "capsule.json"), JSON.stringify(jj));
    check(refused(() => C.openCapsule(d).image()), `split capsule: blob file ${what} refused`);
  }
  writeFileSync(join(d, "capsule.json"), JSON.stringify(j)); check(C.openCapsule(d).image().toString() === "abcdefg", "split capsule: the valid one still opens");
}

// ---- 2. the fuzzer: random mutations of a valid capsule's header; refused, or opened and unpacked inside out/
{
  const N = +arg("--fuzz", 600); let s = +arg("--seed", 1) >>> 0 || 1;
  const rnd = (k) => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s % k; };
  const evil = ["..", "../..", "/", "\\", "C:\\", "\\\\srv\\s", "__proto__", "constructor", "$(id)", "`id`", "; id", "\n", "\u0000", "%2e%2e%2f", "javascript:x", -1, 1e308, 2 ** 53, NaN, null, true, [], {}, "", "a".repeat(5000)];
  const paths = [["source", "case"], ["snapshots", "points", 0, "k"], ["snapshots", "points", 0, "blob"], ["run", "seed"], ["run", "params", "clock"], ["run", "params", "mem"], ["run", "params", "at"], ["run", "params", "evil"], ["run", "args", 0], ["expected", "hash"], ["url"], ["image", "layers", 0, "chunks", 0], ["image", "layers", 0, "ref"], ["blobs", "image.000", "offset"], ["blobs", "image.000", "file"], ["trace", "vAt", 0], ["replay"], ["title"]];
  let opened = 0, refusedN = 0, escaped = 0, crashed = 0;
  for (let i = 0; i < N; i++) {
    const p = paths[rnd(paths.length)], v = evil[rnd(evil.length)];
    let bytes;
    try { bytes = pack((h) => { let o = h; for (const k of p.slice(0, -1)) { if (o[k] == null || typeof o[k] !== "object") o[k] = typeof p[p.indexOf(k) + 1] === "number" ? [] : {}; o = o[k]; } o[p[p.length - 1]] = v; }); }
    catch { refusedN++; continue; } // the header itself cannot be built (e.g. a bad blob map): nothing to open
    if (rnd(4) === 0) { const b = Buffer.from(bytes); b[12 + rnd(Math.max(1, b.length - 12))] ^= 1 << rnd(8); bytes = b; } // and a flipped bit somewhere
    let c;
    try { c = C.openCapsule(bytes); } catch (e) { if (e instanceof RangeError || e instanceof TypeError && !/JSON/.test(e.message)) { crashed++; console.log(`  fuzz ${i}: ${p.join(".")}=${JSON.stringify(v)?.slice(0, 30)}: ${e.constructor.name} ${e.message}`); } refusedN++; continue; }
    opened++;
    const out = resolve(W, `fz-${i}`); let files = [];
    try { files = C.unpack(c, out).files; } catch {}
    if (existsSync(out)) files.push(...walk(out));
    if (files.some((f) => !inside(out, f))) { escaped++; console.log(`  fuzz ${i}: wrote outside: ${p.join(".")}=${JSON.stringify(v)}`); }
    rmSync(out, { recursive: true, force: true });
  }
  check(escaped === 0, `fuzz: ${N} mutations, ${opened} opened, ${refusedN} refused, none wrote outside the output directory`);
  check(crashed === 0, "fuzz: no mutation crashes the parser with an internal error (TypeError / RangeError)");
  check(walk(W).every((f) => inside(resolve(W), f)), "fuzz: the work directory holds every file written");
}

// ---- 2b. decompression bombs: a park point inflates to its recorded size at most; guest memory is bounded
{
  const { gzipSync } = await import("node:zlib"); const PK = await import("../lib/park.mjs");
  const bomb = gzipSync(Buffer.alloc(64 << 20)); // 64 MiB of zeros in ~64 KB
  const r0 = process.memoryUsage().rss; let e = null;
  try { PK.decodePark({ decodeSnapshot: () => ({}) }, bomb, { raw: 4096 }); } catch (x) { e = x.message; }
  check(/does not inflate|inflates to/.test(e || "") && process.memoryUsage().rss - r0 < 48 << 20, `park point: a ${bomb.length}-byte gzip bomb is stopped at its recorded size (${e})`);
  e = null; try { PK.decodePark({ decodeSnapshot: () => ({}) }, bomb, {}); } catch (x) { e = x.message; }
  check(/raw snapshot size/.test(e || ""), "park point: no recorded size, no inflation");
  const ok = PK.decodePark({ decodeSnapshot: (b) => ({ n: b.length }) }, gzipSync(Buffer.alloc(1000, 7)), { raw: 1000 });
  check(ok.snap.n === 1000, "park point: an honest one decodes");
  check(refused(() => C.openCapsule(pack((h) => { h.snapshots.points[0].raw = 2 ** 40; }))), "refused: a park point that claims a 1 TiB snapshot");
  check(refused(() => C.openCapsule(pack((h) => { h.run.params.mem = 16384; }))), "refused: a capsule asking for 16 GiB of guest memory (EXHUMO_CAPSULE_MAX_MEM)");
}

// ---- 3. printed commands: every value of a replay command is quoted
{
  const { replayCommand } = await import("../lib/hunt.mjs");
  const cmd = replayCommand("img.cpio.gz", "1; touch /tmp/x", { clock: "exhumo-clock-1", chaos: "0$(id)", jump: 4, step: 0.02, jitter: 1, mem: 256 }, [], "`id`");
  check(!/--seed 1;|--chaos 0\$|--expect `/.test(cmd), `replayCommand quotes the seed, the schedule and the hash (${cmd})`);
  check(replayCommand("img.cpio.gz", 138, { clock: "exhumo-clock-1", chaos: 0.05, jump: 4, step: 0.02, jitter: 1, mem: 256 }, ["1", "1", "4", "1000"], "860a2ea8aa97") === `${process.env.EXHUMO_CMD || "exhumo"} replay img.cpio.gz --seed 138 --chaos 0.05 --jump 4 --expect 860a2ea8aa97 -- 1 1 4 1000`, "replayCommand: the published gallery command is unchanged");
}

// ---- 4. proof bundles (a CI artifact of a PR): REPRO and NEXT ACTION carry no injected command
{
  const { bundleSections } = await import("../lib/agent.mjs");
  const d = join(W, "bundle"); mkdirSync(d, { recursive: true });
  const m = { schema: "exhumo.proof-bundle/1", files: {}, tests: [{ test: "TestX", pkg: "-toolexec=sh", found: true, seed: "7 -- ; touch /tmp/pwned #", hash: "abcabcabcabc", failSeeds: [7], runs: 9, image: "../../img.cpio.gz", params: { chaos: "0$(touch /tmp/p)", jump: 4, clock: "x;id" }, args: [] }] };
  const s = bundleSections(d, m);
  check(!/touch|\$\(|;id/.test(`${s.repro}\n${s.next}`), `bundle: malformed seed / params are not printed as commands (${s.repro} | ${s.next})`);
  m.tests[0].seed = 7; m.tests[0].args = ["x';Write-Output INJECTED;'"];
  check(!/INJECTED/.test(bundleSections(d, m).repro), "bundle: an argument with a quote is not printed (PowerShell breakout)");
  m.tests[0].args = []; m.tests[0].image = "img.cpio.gz";
  const s2 = bundleSections(d, m);
  check(/--seed 7 --chaos 0\.05 --jump 4 --expect abcabcabcabc/.test(s2.repro) && !/\$\(|;id/.test(s2.repro), `bundle: a well-formed test gives its replay, with the schedule's defaults for malformed values (${s2.repro})`);
}

// ---- 5. certificate build recipes (check-cert --rebuild): no flag, no path, no toolchain by path
{
  const { checkRecipe } = await import("../lib/cert-run.mjs");
  const ok = (r) => { try { checkRecipe(r); return true; } catch { return false; } };
  const good = { kind: "go", commit: "a".repeat(40), pkg: "./internal/x", test: true, tags: "netgo", go: "go1.24.7", race: false };
  check(ok(good) && ok({ ...good, pkg: "." }) && ok({ ...good, pkg: "./..." }) && ok({ ...good, pkg: "example.com/m/pkg" }) && ok({ ...good, go: "1.26" }), "recipe: commits, packages, tags and Go versions of real certificates pass");
  for (const [k, r] of Object.entries({ "pkg -toolexec": { ...good, pkg: "-toolexec=sh -c id" }, "pkg absolute": { ...good, pkg: "/etc" }, "pkg ..": { ...good, pkg: "../../x" }, "commit flag": { ...good, commit: "--output=/tmp/x" }, "commit ref": { ...good, commit: "HEAD" },
    "subdir ..": { ...good, subdir: "../../../home" }, "subdir absolute": { ...good, subdir: "/tmp" }, "tags flag": { ...good, tags: "x -toolexec=sh" }, "go path": { ...good, go: "/tmp/evil/go" }, "go relative": { ...good, go: "./go" }, "race string": { ...good, race: "yes" } }))
    check(!ok(r), `recipe refused: ${k}`);
  const { build } = await import("../lib/build.mjs");
  let e = null; try { build("-toolexec=/bin/sh", { test: true, outDir: join(W, "b") }); } catch (x) { e = x.message; }
  check(/must not start with "-"/.test(e || ""), "build: a package path that is a flag is refused");
}

// ---- 6. schedule parameters of certificates (check-cert) and capsules: allow-list
{
  const ok = (p) => { try { checkParams(p); return true; } catch { return false; } };
  check(ok({ mode: "boot", at: null, clock: "exhumo-clock-1", chaos: 0.05, jump: 4, step: 0.02, jitter: 1, mem: 256, kenv: "" }) && ok({ mode: "boot", clock: "exhumo-smp-1", chaos: 0, jump: 0, mem: 256, kenv: "", smp: { cpus: 2, qmin: 2000, qmax: 20000, nsi: 3, nsk: 50, eps: 0.00005 } })
    && ok({ mode: "boot", clock: "exhumo-park-1", chaos: 0.05, jump: 4, mem: 256, park: { every: 4000, unit: "reads" }, zeroFree: true }) && ok({ mode: "fork", at: "out:ready", clock: "explore", pp: { p: 0.1, qmax: 5000, jump: 4 }, mem: 256 }), "schedule: every clock's parameters pass");
  check(!ok({ snapfile: "/tmp/x" }) && !ok({ outdir: "/tmp" }) && !ok({ match: "(a+)+" }) && !ok({ memlog: true }) && !ok({ mem: 1e9 }), "schedule: engine options that are not schedule parameters are refused");
  check(isName("image.000") && isName("grpc-go-6854") && !isName("..") && !isName("a/b") && !isName("a\\b") && !isName("C:x") && !isName(""), "plain names: no separator, no drive, no ..");
}

// ---- 7. quarantine sources: a ${VAR} from config or options never becomes a secret, the token goes to its vendor only
{
  const S = await import("../lib/quarantine-sources.mjs");
  const env = { DD_API_KEY: "dd-secret", DD_APP_KEY: "dd-app", GITLAB_TOKEN: "gl-secret", GITHUB_TOKEN: "gh-secret" };
  const refusedReq = (req, e = env) => { try { S.fillRequest(req, e); return false; } catch { return true; } };
  check(refusedReq(S.datadogRequest({ site: "evil.example/x?" })) && refusedReq(S.datadogRequest({ site: "evil.example#" })), "datadog: a site that is not a Datadog host does not get the API keys");
  const dd = S.fillRequest(S.datadogRequest({ site: "datadoghq.eu" }), env); check(dd.headers["DD-API-KEY"] === "dd-secret" && dd.url.startsWith("https://api.datadoghq.eu/"), "datadog: the EU site works");
  check(refusedReq(S.gitlabRequest({ base: "https://evil.example", project: "a/b", pipeline: "1" })), "gitlab: GITLAB_TOKEN is not sent to an arbitrary host");
  check(!refusedReq(S.gitlabRequest({ base: "https://gitlab.acme.test", project: "a/b", pipeline: "1" }), { ...env, CI_SERVER_HOST: "gitlab.acme.test" }), "gitlab: a self-managed instance of this pipeline (CI_SERVER_HOST) works");
  let bk = null; try { bk = S.fillRequest(S.buildkiteRequest({ org: "${GITHUB_TOKEN}", suite: "s" }), { ...env, BUILDKITE_API_TOKEN: "bk" }); } catch { bk = null; }
  check(!bk || (!bk.url.includes("gh-secret") && !JSON.stringify(bk.headers).includes("gh-secret")), "buildkite: ${GITHUB_TOKEN} in an option never becomes the secret");
  const bk2 = S.fillRequest(S.buildkiteRequest({ org: "acme", suite: "api" }), { ...env, BUILDKITE_API_TOKEN: "bk" }); check(bk2.headers.Authorization === "Bearer bk", "buildkite: its own token is filled in");
  check(refusedReq({ source: "gitlab", method: "GET", url: "https://gitlab.com/api/v4/${GITHUB_TOKEN}", headers: {} }), "a URL with a ${...} placeholder is refused");
}

// ---- 8. notifications: incident fields cannot steer a URL that send() fills with secrets
{
  const F = await import("../lib/integrations/out/format.mjs");
  const r = { incident: { id: "inc-0123456789ab", title: "t", source: { kind: "test-failure", system: "x" }, repo: { name: "a/b/../../../repos/evil/x/issues?t=${GITHUB_TOKEN}" }, tags: { "pagerduty.incident": "P1/../../x?${PAGERDUTY_API_TOKEN}" } }, prNumber: "1?${GITHUB_TOKEN}", lookup: { verdict: "new family", related: [] }, job: { kind: "triage" }, result: { status: "planned", proof: { status: "pending" } } };
  let gh = null, pd = null; try { gh = [].concat(F.github(r, {}))[0]; } catch (e) { gh = { url: `error ${e.message}` }; }
  try { pd = F.pagerduty(r, {}); } catch (e) { pd = { url: `error ${e.message}` }; }
  check(!/\$\{|\.\./.test(gh.url) && !/\$\{|\.\./.test(pd.url), `notify: an incident's repo, PR number and PagerDuty id stay out of the URL (${gh.url} | ${pd.url})`);
}

// ---- 8b. Atlas queries (an issue paste, a CI log, a webhook): parsing stays linear
{
  const A = await import("../lib/atlas-search-core.mjs");
  for (const [k, t] of Object.entries({ "200 KB of a": "a".repeat(200000), "200 KB of a.": "a.".repeat(100000), "200 KB of a/": "a/".repeat(100000), "200 KB of method frames": "a.(*T).m ".repeat(22000) })) {
    const t0 = performance.now(); A.parseQuery(t); const ms = performance.now() - t0;
    check(ms < 3000, `atlas query: ${k} parses in ${ms.toFixed(0)} ms (was quadratic: about a minute)`);
  }
}

// ---- 9. the viewer: a Content-Security-Policy, and the inline script it allows is the one in the page
{
  const html = readFileSync(join(ROOT, "viewer", "index.html"), "utf8");
  const csp = (html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/) || [])[1] || "";
  const inl = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => `'sha256-${createHash("sha256").update(m[1]).digest("base64")}'`);
  check(/script-src 'self'/.test(csp) && !/unsafe-inline'[^;]*;?\s*$|script-src[^;]*unsafe-inline/.test(csp) && /connect-src 'self'/.test(csp) && /object-src 'none'/.test(csp), "viewer: a CSP without inline or remote scripts, fetching from its own origin only");
  check(inl.every((h) => csp.includes(h)), "viewer: the CSP allows exactly the page's inline script (edit its hash with the script)");
  const js = readFileSync(join(ROOT, "viewer", "viewer.js"), "utf8");
  check(/sameDir\(qp\)/.test(js) && !/data-v="\$\{q\.V\}"/.test(js) && /httpUrl\(c\.url\)/.test(js), "viewer: ?capsule= is same-directory only, timeline buttons and the issue link are escaped and checked");
}

rmSync(W, { recursive: true, force: true });
console.log(`\n${n - fails}/${n} passed`);
process.exit(fails ? 1 : 0);
