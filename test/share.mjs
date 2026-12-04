// exhumo share (opt-in): capsule format (exhumo.capsule/2, and /1 still written with --capsule-format 1 and read), tiers,
// snippets, and an end-to-end share of the grpc-go #6854 gallery case (the viewer's code, run in Node, must give the
// published hash 860a2ea8aa97; the fixed build 200ebbec5256). Other clocks: test/capsule.mjs.
//   node test/share.mjs            (needs the gallery images in gallery/; skips the end-to-end part without them)
// The browser half (headless Chrome, same hash in the browser): python3 test/share-browser.py <bundle dir>
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import * as S from "../lib/share.mjs";
import { openCapsule, verify as verifyCapsule } from "../lib/capsule.mjs";
import { hashLines, cmdlineOf } from "../viewer/replay-core.js";

const CLI = fileURLToPath(new URL("../bin/exhumo.mjs", import.meta.url));
let fails = 0; const check = (c, m) => { console.log(`${c ? "PASS" : "FAIL"} ${m}`); if (!c) fails++; };

// --- units
const chunks = [[10, 1.5, "init: lo up"], [11, 1.6, "\r\n"], [500, 90, "panic: "], [501, 90.2, "send on closed channel\r\n"], [520, 95, "goroutine 1\r\n"], [530, 96, "KA_DONE status=512"]];
const cm = S.crashMarker(chunks, "panic: send on closed channel");
check(cm.n === 501 && cm.V === 90.2 && cm.Vend === 95, "crash marker: the piece that completes the signature, and the end of the failure output");
check(S.failureLine("=== RUN TestX\n--- FAIL: TestX (0.03s)\n    x_test.go:21: round 14: dialed 2 times, want 1\nFAIL\n", null) === "x_test.go:21: round 14: dialed 2 times, want 1", "failure line of a Go test: the assertion");
check(hashLines("[ 0.1] boot\nhello\n\nKA_DONE status=0\n").join("|") === "hello", "hash lines: no kernel log, no KA_DONE (lib/engine.mjs rule)");
check(cmdlineOf({ args: ["1", "2"], params: {} }) === "console=hvc0 rdinit=/init quiet  -- /prog 1 2", "kernel command line: byte-identical to lib/engine.mjs (two spaces without --kenv)");
check(S.shareArgv(["x", "--exh", "--no-image", "--seed", "3", "--", "--exh"]).join(" ") === "x --exh=true --no-image=true --seed 3 -- --exh", "share flags without a value; program args untouched");
check(S.shareable({ clock: "exhumo-clock-1", mode: "boot" }) === null && S.shareable({ clock: "explore", mode: "boot", pp: { p: 0.1, qmax: 5000, jump: 4 } }) === null && S.shareable({ clock: "exhumo-smp-1", mode: "boot", smp: { cpus: 2 } }) === null && /fork/.test(S.shareable({ clock: "exhumo-clock-1", mode: "fork", at: "out:x" })) && /park/.test(S.shareable({ clock: "exhumo-park-1", mode: "boot" })), "browser replay: clock-1, explore/faithful (+ --pp) and --smp boot runs; park and fork runs show the recording, with the reason");
check(S.shareableV1({ clock: "exhumo-clock-1", mode: "boot" }) === null && /capsule\/2/.test(S.shareableV1({ clock: "explore", mode: "boot", pp: {} })) && /fork/.test(S.shareableV1({ clock: "exhumo-clock-1", mode: "fork" })), "--capsule-format 1: exhumo-clock-1 boot runs only, as before");
{
  const f = S.shareTier({}, { HOME: "/nonexistent" }), t = S.shareTier({ tier: "team" }, {});
  check(f.tier === "free" && f.visibility === "public" && f.retentionDays === 30 && t.visibility === "private" && t.retentionDays === 365, "tiers: free = public 30 days, team = private 1 year");
  let e1 = null; try { S.shareTier({ private: "true" }, { HOME: "/nonexistent" }); } catch (e) { e1 = e.message; }
  check(/team/.test(e1 || ""), "a private capsule needs the team tier");
  check(S.shareTier({}, { EXHUMO_SHARE_TIER: "team" }).tier === "team", "tier from EXHUMO_SHARE_TIER");
}

// the explanation a share carries (share page "why", ISSUE.md, capsule): the same root cause as the agent format.
// Real explain reports of a lost-update race (test/fixtures/agent/tinybank-*): never the test's own line.
for (const [f, want] of [["tinybank-12", /^bank\/bank\.go:10 — /], ["tinybank-race", /^bank\/bank\.go:10 — The race detector reports a data race/], ["tinybank-6", /^Location uncertain \(candidates: bank\/bank\.go:10\)/]]) {
  const doc = JSON.parse(readFileSync(new URL(`./fixtures/agent/${f}.explain.json`, import.meta.url), "utf8"));
  const b = await S.explainBlock(doc);
  check(want.test(b.rootCause || "") && b.race?.crash?.file === "bank/bank.go" && b.race.crash.line === 10 && !!b.race.uncertain === /uncertain/.test(b.rootCause), `share explanation of ${f}: ${String(b.rootCause).slice(0, 60)}...; race.crash ${b.race?.crash?.file}:${b.race?.crash?.line}`);
}

// --- end to end on the gallery case
const W = mkdtempSync(join(process.env.EXHUMO_TEST_TMP || tmpdir(), "exhumo-share-"));
const share = (...a) => spawnSync(process.execPath, [CLI, "share", ...a], { encoding: "utf8", maxBuffer: 64 << 20, env: { ...process.env, EXHUMO_SHARE_TIER: "free" } });
if (!existsSync(fileURLToPath(new URL("../gallery/grpc6854-buggy.cpio.gz", import.meta.url)))) console.log("SKIP end-to-end: gallery/grpc6854-buggy.cpio.gz not here");
else {
  const r = share("grpc-go-6854", "-o", join(W, "b"), "--url", "https://example.invalid/b/", "--preview", "none", "--json");
  const j = JSON.parse(r.stdout || "{}");
  check(r.status === 0 && j.hash === "860a2ea8aa97" && j.status === "FAIL" && j.sig === "panic: send on closed channel", `share grpc-go-6854: the viewer's code in Node gives the published hash (${j.hash})`);
  const cap = openCapsule(join(W, "b")); const c = cap.view;
  check(c.format === "exhumo.capsule/2" && existsSync(join(W, "b", "exhumo.capsule")) && c.run.seed === 138 && c.expected.hash === "860a2ea8aa97" && c.run.params.clock === "exhumo-clock-1" && /^sha256:[0-9a-f]{64}$/.test(c.id), "capsule: one exhumo.capsule file (exhumo.capsule/2): seed, clock, expected hash, run id");
  check(createHash("sha256").update(cap.image()).digest("hex") === c.image.sha256 && c.image.sha256 === "80f16b32ca7b2ab8867f0a00024a4ed2d6ca047d88341db23337ce4ebbbcc179" && c.image.layers.length === 1 && c.image.layers[0].role === "image", "capsule: image blobs reassemble to the gallery image");
  check(c.browser?.replay === true && c.engine?.wasmSha256 && j.format === "exhumo.capsule/2" && j.capsule === join(W, "b", "exhumo.capsule"), "capsule: replays in the browser; share --json gives the capsule's path");
  check(c.trace.chunks.length > 50 && c.crash && c.crash.V > 11000 && c.crash.V < c.expected.vms && c.trace.vAt.length > 100, `capsule: timeline with the crash at ${c.crash?.V} ms virtual`);
  check(c.share.tier === "free" && c.share.visibility === "public" && Date.parse(c.share.expires) > Date.now(), "capsule: free tier, public, with an expiry date");
  for (const f of ["index.html", "viewer.json", "viewer/viewer.js", "viewer/worker.js", "viewer/replay-core.js", "viewer/smp-web.js", "coi-sw.js", "lib/clock2.mjs", "lib/pp.mjs", "lib/syscost.mjs", "lib/smp/core.mjs", "engine/smp/wasmrw.mjs", "engine/smp/thunks.mjs", "viewer/unkernel/web.mjs", "viewer/unkernel/_chunks/core.mjs", "viewer/unkernel/unkernel.wasm.gz", "viewer/unkernel/LICENSE", "preview.svg", "ISSUE.md", "chat.txt", "jira.txt"]) check(existsSync(join(W, "b", f)), `bundle has ${f}`);
  check(readFileSync(join(W, "b", "viewer", "unkernel", "_chunks", "core.mjs"), "utf8").includes("__unkernelJitDet"), "bundle engine carries the JIT determinism patch (same runs as Node)");
  const html = readFileSync(join(W, "b", "index.html"), "utf8");
  check(html.includes('og:image" content="https://example.invalid/b/preview.') && html.includes("<title>grpc-go #6854"), "index.html: link preview (og:image) and title");
  check(!/https?:\/\/(?!example\.invalid|github\.com|www\.w3\.org)/.test(html.replace(/<a [^>]*>/g, "")), "index.html loads nothing from other origins");
  check(/860a2ea8aa97/.test(j.snippet) && /exhumo gallery replay grpc-go-6854/.test(j.snippet), "issue snippet: hash and replay command");
  // exhumo.capsule/1 (--capsule-format 1): written as before, and still read (openCapsule, share unpack, capsule verify)
  const r2 = share("grpc-go-6854", "-o", join(W, "x"), "--capsule-format", "1", "--exh", "--no-viewer", "--preview", "none", "--json");
  const exh = readFileSync(join(W, "x", "capsule.exh"));
  const u = S.unpackExh(exh);
  check(r2.status === 0 && u.capsule.format === "exhumo.capsule/1" && u.capsule.expected.hash === "860a2ea8aa97" && createHash("sha256").update(u.image).digest("hex") === u.capsule.image.sha256, `--capsule-format 1 --exh: an exhumo.capsule/1 capsule.exh as before (${exh.length} bytes)`);
  const r3 = spawnSync(process.execPath, [CLI, "share", "unpack", join(W, "x", "capsule.exh"), "-o", join(W, "img.cpio.gz"), "--json"], { encoding: "utf8" });
  check(r3.status === 0 && statSync(join(W, "img.cpio.gz")).size === u.capsule.image.size, "share unpack writes the checked image (/1)");
  const r3b = spawnSync(process.execPath, [CLI, "share", "unpack", join(W, "b", "exhumo.capsule"), "-o", join(W, "img2.cpio.gz"), "--json"], { encoding: "utf8" });
  check(r3b.status === 0 && statSync(join(W, "img2.cpio.gz")).size === u.capsule.image.size, "share unpack writes the checked image (/2)");
  const r3c = share("grpc-go-6854", "-o", join(W, "v1d"), "--capsule-format", "1", "--no-viewer", "--preview", "none", "--json");
  const v1 = openCapsule(join(W, "v1d"));
  check(r3c.status === 0 && v1.version === 1 && existsSync(join(W, "v1d", "capsule", "image.000")) && v1.view.image.layers[0].chunks.length === v1.header.image.chunks.length && createHash("sha256").update(v1.image()).digest("hex") === c.image.sha256 && v1.view.id === undefined, "--capsule-format 1 (capsule/ + image.NNN) loads through openCapsule: the same image");
  const vv = await verifyCapsule(v1, { trace: true });
  check(vv.verdict === "verified" && vv.rows[0]?.got?.hash === "860a2ea8aa97" && vv.trace?.sameTimeline, `exhumo.capsule/1 still replays: engine ${vv.rows[0]?.got?.hash}, viewer code ${vv.trace?.hash} (timeline ${vv.trace?.sameTimeline ? "identical" : "different"})`);
  // hash only
  const r4 = share("grpc-go-6854", "-o", join(W, "h"), "--no-image", "--no-viewer", "--preview", "none", "--json");
  const j4 = JSON.parse(r4.stdout || "{}");
  check(r4.status === 0 && j4.capsuleBytes < 64 * 1024 && !j4.imageEmbedded, `--no-image: capsule of ${j4.capsuleBytes} bytes (hash of the image only)`);
  // the fixed build: its own published hash
  const r5 = share("grpc-go-6854", "--fixed", "-o", join(W, "f"), "--no-viewer", "--preview", "none", "--json");
  const j5 = JSON.parse(r5.stdout || "{}");
  check(r5.status === 0 && j5.hash === "200ebbec5256" && j5.status === "ok", `share grpc-go-6854 --fixed: published hash 200ebbec5256 (${j5.hash})`);
}
rmSync(W, { recursive: true, force: true });
console.log(fails ? `\nshare: ${fails} FAILED` : "\nshare: all passed");
process.exit(fails ? 1 : 0);
