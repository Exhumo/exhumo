// Engine layer tests: the frozen unkernel fork (engine/), its install, the layer boundary, the GPL source check and
// the upstream watch. CPU only, no guest runs (the hashes are checked by test/gallery.mjs, test/e2e.mjs, the SMP
// reference and the PC cross-check: docs/engine-interface.md "Proving an engine change").
//   node test/engine.mjs        (SKIP_PACK=1 skips the npm pack + offline consumer install part)
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, readdirSync, cpSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readTgz, writeTgz } from "../engine/tar.mjs";
import * as A from "../engine/apply.mjs";
import * as Engine from "../engine/index.mjs";
import { checkUnkernel, PIN } from "../lib/unkernel-pin.mjs";
import { checkTree, loadTree, checkHistory } from "../tools/check-gpl-source.mjs";
import { compare } from "../tools/upstream-watch.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const W = join(ROOT, "test/work/engine"); rmSync(W, { recursive: true, force: true }); mkdirSync(W, { recursive: true });
let failures = 0, n = 0;
const check = (c, msg) => { n++; console.log(`${c ? "PASS" : "FAIL"} ${msg}`); if (!c) failures++; };
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const M = A.forkManifest();
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
// upstream's published tarball (with the renderer wasm files), outside the repository: fork.json "upstream.registry".
// Only the checks that need the renderers' bytes use it; without it they are skipped.
const ORIGINAL = process.env.EXHUMO_UPSTREAM_TGZ && existsSync(process.env.EXHUMO_UPSTREAM_TGZ) ? process.env.EXHUMO_UPSTREAM_TGZ : null;
const applied = (r) => r.report.every((x) => x.state === "applied" || (x.name.startsWith("0004") && x.state === "already in"));

// ---- 1. the vendored upstream package
{
  const b = readFileSync(A.upstreamTarball());
  const side = readFileSync(A.upstreamTarball() + ".sha256", "utf8").split(/\s+/)[0];
  check(!A.checkUpstreamTarball().length && side === sha256(b), `vendored tarball ${M.vendored.tarball}: sha256 ${sha256(b).slice(0, 16)} (= .sha256 file and fork.json), npm integrity and inner tar as recorded`);
  const inside = readTgz(b);
  check(M.vendored.strippedFrom === M.upstream.sha256 && M.vendored.removed.map((x) => x.file).sort().join() === M.removed.join() && M.removed.every((f) => !inside.has(f)) && !readdirSync(join(ROOT, "engine/upstream")).some((f) => f === M.upstream.tarball.split("/").pop()),
    `the vendored tarball is upstream's ${M.upstream.sha256.slice(0, 16)} without ${M.removed.join(", ")} (no source for them); upstream's own tarball is not in the repository`);
  if (ORIGINAL) check(!A.checkUpstreamTarball({ original: ORIGINAL }).length, `EXHUMO_UPSTREAM_TGZ is upstream's tarball (sha256, sha512 as published) and stripping it gives the vendored tar byte for byte`);
  else console.log("SKIP re-strip of upstream's tarball (set EXHUMO_UPSTREAM_TGZ to the file from " + M.upstream.registry + ")");
  const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8")).packages["node_modules/unkernel"];
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  check(lock.resolved === `file:engine/${M.vendored.tarball}` && lock.integrity === M.vendored.integrity && lock.version === M.upstream.version && pkg.dependencies.unkernel === `file:engine/${M.vendored.tarball}` && pkg.bundleDependencies?.includes("unkernel"),
    "package.json and the lockfile take unkernel from the vendored tarball (no registry fetch) and bundle the fork into the npm package");
  check(M.series.every((p) => sha256(readFileSync(join(A.PATCH_DIR, p.name), "utf8").replace(/\r\n/g, "\n")) === p.sha256) && A.loadSeries().map((p) => p.name).join() === M.series.map((p) => p.name).join(),
    `patch series ${M.series.map((p) => p.name.slice(0, 4)).join(" ")} is the one fork.json was made from`);
}

// ---- 2. tarball + patches = the fork, byte for byte; the installed copy is the fork
{
  const r = A.buildFromTarball();
  check(r.ok && !r.problems.length && applied(r), `tarball + ${r.report.length} patches -> exactly the fork (${Object.keys(M.files).length} files, sha256 each; 0004's deletions already in)`);
  check(r.tree.get("dist/unkernel.wasm") && sha256(r.tree.get("dist/unkernel.wasm").data) === PIN.wasmSha256 && M.wasmSha256 === PIN.wasmSha256 && M.upstream.version === PIN.version,
    "the kernel wasm is upstream's, unmodified, and the pin (lib/unkernel-pin.mjs) names it");
  check(M.changed.join() === "dist/_chunks/core.mjs,dist/_chunks/node.mjs,dist/web.mjs" && M.removed.join() === "dist/kwvk-naga.wasm,dist/virgl.wasm", "the fork changes only the three JS host files and drops the two GL/Vulkan renderer wasm files");
  const inst = A.readTree(Engine.sdkDir());
  check(!A.verifyTree(inst).length, `installed ${Engine.sdkDir()} is exactly the fork`);
  const c = checkUnkernel();
  check(c.ok && c.fork && c.jitDet, "checkUnkernel: pinned wasm, JIT determinism, JS host = fork");
  check(A.applySeries(inst).report.every((x) => x.state === "already in"), "every patch is detected as already in on the fork (idempotent)");
}

// ---- 3. in-place application: pristine, legacy (patched by the old postinstall), tampered
{
  const up = readTgz(readFileSync(A.upstreamTarball()));
  const d1 = join(W, "pristine"); A.writeTree(d1, up);
  const r1 = A.applyInPlace(d1);
  check(r1.ok && applied(r1) && !A.verifyTree(A.readTree(d1)).length, `pristine vendored package -> fork in place: ${r1.status}`);
  const d2 = join(W, "legacy");
  if (ORIGINAL) {
    const orig = readTgz(readFileSync(ORIGINAL));
    const legacy = new Map(A.readTree(d1)); for (const f of M.removed) legacy.set(f, orig.get(f));
    A.writeTree(d2, legacy);
    const r2 = A.applyInPlace(d2);
    check(r2.ok && r2.report.filter((x) => x.state === "applied").map((x) => x.name).join() === "0004-drop-gl-renderers.edits", `an install patched by the old postinstall (lib/patch-unkernel.mjs) only gets 0004: ${r2.status}`);
    const d0 = join(W, "registry"); A.writeTree(d0, orig);
    const r0 = A.applyInPlace(d0);
    check(r0.ok && r0.report.every((x) => x.state === "applied") && !A.verifyTree(A.readTree(d0)).length, `upstream's package as published -> the same fork in place: ${r0.status}`);
    rmSync(d0, { recursive: true, force: true });
  } else console.log("SKIP legacy and registry installs (they need the renderer files: EXHUMO_UPSTREAM_TGZ)");
  const d3 = join(W, "tampered"); const t = new Map(up); const core = t.get("dist/_chunks/core.mjs");
  t.set("dist/_chunks/core.mjs", { ...core, data: Buffer.from(core.data.toString("utf8").replace("function never() {\n\treturn new Promise(() => {});\n}", "function never() {\n\treturn new Promise(() => { /* edited */ });\n}")) });
  A.writeTree(d3, t); const before = readFileSync(join(d3, "dist/_chunks/core.mjs"));
  const r3 = A.applyInPlace(d3);
  check(!r3.ok && /^NOT patched: 0001/.test(r3.status) && readFileSync(join(d3, "dist/_chunks/core.mjs")).equals(before) && readFileSync(join(d3, "dist/_chunks/node.mjs")).equals(up.get("dist/_chunks/node.mjs").data), `a hand-edited tree is refused and left untouched: ${r3.status.slice(0, 90)}`);
  const cli = spawnSync(process.execPath, [join(ROOT, "engine/apply.mjs"), "--check", d3], { encoding: "utf8" });
  check(cli.status === 1 && /NOT the fork/.test(cli.stderr), "engine/apply.mjs --check exits 1 on it");
  for (const d of [d1, d2, d3]) rmSync(d, { recursive: true, force: true });
}

// ---- 4. patch formats: CRLF checkouts, shifted upstream lines (offsets), strict counts
{
  const crlf = A.loadSeries().map((p) => (p.kind === "diff" ? A.parseUnified(p.text.replace(/\n/g, "\r\n")) : A.parseEdits(p.text.replace(/\n/g, "\r\n"))));
  const lf = A.loadSeries().map((p) => p.files ?? p.ops);
  check(JSON.stringify(crlf) === JSON.stringify(lf), "patch files parse the same from a CRLF (Windows) checkout");
  const up = readTgz(readFileSync(A.upstreamTarball())); const core = up.get("dist/_chunks/core.mjs");
  const shifted = new Map(up); shifted.set("dist/_chunks/core.mjs", { ...core, data: Buffer.from("// a\n// b\n// c\n" + core.data.toString("utf8")) });
  const r = A.applySeries(shifted);
  check(r.ok && /offsets 3,3/.test(r.report[0].detail) && r.tree.get("dist/_chunks/core.mjs").data.toString("utf8").slice(15) === A.buildFromTarball().tree.get("dist/_chunks/core.mjs").data.toString("utf8"), "a unified-diff hunk found 3 lines lower applies at its offset (reported), no fuzz");
  const node = up.get("dist/_chunks/node.mjs"); const extra = new Map(up); extra.set("dist/_chunks/node.mjs", { ...node, data: Buffer.concat([node.data, Buffer.from("\n//#v(){let e=performance.now();this.stats.collected\n")]) });
  check(A.applySeries(extra).report[2].state === "CONFLICT", "an edit whose text occurs a different number of times than recorded is a conflict");
}

// ---- 5. the layer boundary: Exhumo's layer reaches the engine only through engine/index.mjs
{
  const PENDING = new Set(); // none left (lib/share-trace.mjs loads the SDK through Engine.loadSdk())
  const ENGINE_TOOLS = new Set(["tools/check-gpl-source.mjs", "tools/upstream-watch.mjs"]); // engine-side tools: they inspect distributions and releases
  const files = []; const walk = (d) => { for (const e of readdirSync(join(ROOT, d), { withFileTypes: true })) { const p = `${d}/${e.name}`; if (e.isDirectory()) { if (!["node_modules", "work", "fixtures"].includes(e.name)) walk(p); } else if (/\.(mjs|js)$/.test(e.name)) files.push(p); } };
  for (const d of ["bin", "lib", "tools", "viewer"]) walk(d);
  const bad = files.filter((f) => !PENDING.has(f) && !ENGINE_TOOLS.has(f)).filter((f) => /import\(\s*["']unkernel["']\s*\)|from\s+["']unkernel["']|resolve\(\s*["']unkernel|node_modules[/\\]unkernel|unkernel\/dist/.test(readFileSync(join(ROOT, f), "utf8")));
  check(!bad.length, `no module of Exhumo's layer imports or reads unkernel directly (${files.length} files${PENDING.size ? `; pending migration: ${[...PENDING].join(", ")}` : ""})${bad.length ? `: ${bad.join(", ")}` : ""}`);
  const eng = readdirSync(join(ROOT, "engine"), { recursive: true }).filter((f) => /\.mjs$/.test(f));
  check(eng.every((f) => !/from\s+["']\.\.\/(\.\.\/)?lib\/|import\(["']\.\.\/(\.\.\/)?lib\//.test(readFileSync(join(ROOT, "engine", f), "utf8"))), "engine/ imports nothing from Exhumo's layer (lib/): the dependency goes one way");
  check(!existsSync(join(ROOT, "lib/smp/wasmrw.mjs")) && !existsSync(join(ROOT, "lib/smp/thunks.mjs")) && /engine\/index\.mjs/.test(readFileSync(join(ROOT, "lib/smp/detsmp.mjs"), "utf8")), "the SMP rewriter and its thunks live in engine/smp/; the scheduler (lib/smp/detsmp.mjs) uses them through the interface");
  const sideEffects = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(new URL("../engine/index.mjs", import.meta.url).href)}); const loaded = Object.keys(globalThis).filter((k) => k.startsWith("__unkernel")); console.log(JSON.stringify(loaded));`], { encoding: "utf8" });
  check(sideEffects.stdout.trim() === "[]", "importing engine/index.mjs does not load the SDK (engines install their clock first)");
}

// ---- 6. SMP: the rewriter, the derived CPU runner and the rewritten module are the pinned ones
{
  check(sha256(Engine.rewriterSource()) === M.smp.rewriterSha256, `SMP rewriter engine/smp/wasmrw.mjs sha256 ${M.smp.rewriterSha256.slice(0, 16)} (also the SMP module cache key)`);
  const { deriveCpuRunnerSource, cpuRunnerSha256 } = await import("../engine/smp/cpu-runner.mjs");
  check(cpuRunnerSha256(deriveCpuRunnerSource(readFileSync(Engine.sdkFilePath("_chunks/node.mjs"), "utf8"))) === M.smp.cpuRunnerSha256, "the in-thread CPU runner derived from the SDK's worker source is the pinned one");
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const E = await import(${JSON.stringify(new URL("../engine/index.mjs", import.meta.url).href)});
    const core = await E.loadSdkChunk("core.mjs"); let b = E.kernelWasmBytes(); b = (await core.gunzipIfNeeded?.(b)) ?? b;
    const smp = await core.smpKernelFromBundle(new Uint8Array(b)); const rw = E.rewrite(smp);
    (await import("node:fs")).writeFileSync(${JSON.stringify(join(W, "smp-rw.wasm"))}, rw.bytes);
    console.log((await import("node:crypto")).createHash("sha256").update(rw.bytes).digest("hex"));`], { encoding: "utf8", maxBuffer: 1 << 20 });
  check(r.stdout.trim() === M.smp.moduleSha256, `SMP-rewritten kernel module sha256 ${r.stdout.trim().slice(0, 16) || r.stderr.slice(0, 200)} (pinned ${M.smp.moduleSha256.slice(0, 16)})`);
}

// ---- 7. GPL source check: synthetic distributions
{
  const wasm = readFileSync(Engine.sdkFilePath("unkernel.wasm"));
  const gpl = Object.fromEntries(Engine.GPL_NOTICE_FILES.map((f) => [f, readFileSync(join(ROOT, "engine/gpl", f))]));
  const lic = readFileSync(join(Engine.sdkDir(), "LICENSE"));
  const T = (o) => new Map(Object.entries(o));
  check(checkTree(T({ "a/unkernel.wasm": wasm, "a/LICENSE": lic, ...Object.fromEntries(Object.entries(gpl).map(([k, v]) => [`a/${k}`, v])) })).ok, "wasm + GPL text + notices beside it: pass");
  const r0 = checkTree(T({ "x/y/renamed.bin": wasm }));
  check(!r0.ok && r0.carriers.length === 1 && /no GPL-2.0 text/.test(r0.problems[0]), "a renamed copy without notices is found by content and fails");
  const gz = (await import("node:zlib")).gzipSync(wasm, { level: 1 });
  check(checkTree(T({ "v/k.txt": Buffer.from(gz.toString("base64")) })).carriers.length === 1, "a gzipped, base64-encoded copy is found too");
  // the renderers are known by hash (patch 0004); their bytes are not in the repository: a stand-in with its hash added
  const virgl = ORIGINAL ? readTgz(readFileSync(ORIGINAL)).get("dist/virgl.wasm").data : Buffer.concat([Buffer.from([0, 0x61, 0x73, 0x6d]), Buffer.alloc(200, 7)]);
  const known = ORIGINAL ? null : { dropped: { [sha256(virgl)]: "virgl.wasm (stand-in)" } };
  check(/renderer/.test(checkTree(T({ "a/virgl.wasm": virgl, "a/LICENSE": lic, ...Object.fromEntries(Object.entries(gpl).map(([k, v]) => [`a/${k}`, v])) }), { known }).problems.join()), `a GL renderer wasm (no source in the kit) always fails${ORIGINAL ? "" : " (stand-in bytes)"}`);
  check(/renderer/.test(checkTree(T({ "r/pkg.tgz": writeTgz(new Map([["LICENSE", { data: lic }], ["dist/virgl.wasm", { data: virgl }]])) }), { known }).problems.join()), "a renderer inside a nested tarball fails too");
  const full = T({ "a/unkernel.wasm": wasm, "a/LICENSE": lic, ...Object.fromEntries(Object.entries(gpl).map(([k, v]) => [`a/${k}`, v])) });
  check(/without the corresponding-source archive/.test(checkTree(full, { channel: "selfhosted" }).problems.join()), "self-hosted/offline channel: notices are not enough, the source archive must be inside");
  check(checkTree(full, { release: true }).ok, "--release: the source download notice names the archive (sha256 and https URL of the release asset): pass");
  const tmpl = new Map(full); tmpl.set("a/SOURCE-DOWNLOAD.txt", Buffer.from("Download: [MIRROR URL]\n"));
  check(/still a template/.test(checkTree(tmpl, { release: true }).problems.join()) && checkTree(tmpl).ok, "--release: a source download notice with [PLACEHOLDERS] is blocked (npm mode passes)");
  const nourl = new Map(full); nourl.set("a/SOURCE-DOWNLOAD.txt", Buffer.from(gpl["SOURCE-DOWNLOAD.txt"].toString().replace(/https:\/\/\S+/g, "(ask us)")));
  check(/no https download URL/.test(checkTree(nourl, { release: true }).problems.join()), "--release: a notice without the archive's download URL is blocked");
  if (existsSync(join(W, "smp-rw.wasm"))) check(/SMP-rewritten/.test(checkTree(T({ "cache/smp-rw.wasm": readFileSync(join(W, "smp-rw.wasm")), "cache/LICENSE": lic })).problems.join()), "the SMP-rewritten kernel module is flagged in any distribution (not shipped until Q1 is answered)");
  const other = new Map(full); other.set("a/GPL-SOURCE.md", Buffer.from("source of another binary"));
  check(/does not name this binary/.test(checkTree(other).problems.join()), "notices that name another binary fail");
}

// ---- 8. the real distributions: share viewer bundle, npm package, offline consumer install, git repository
{
  // the viewer bundle that `exhumo share` writes (needs the gallery image; test/share.mjs covers the rest of it)
  if (!existsSync(join(ROOT, "gallery/grpc6854-buggy.cpio.gz"))) console.log("SKIP share viewer bundle: gallery/grpc6854-buggy.cpio.gz not here");
  else {
    const vd = join(W, "viewer");
    const sh = spawnSync(process.execPath, [join(ROOT, "bin/exhumo.mjs"), "share", "grpc-go-6854", "-o", vd, "--preview", "none", "--json"], { encoding: "utf8", maxBuffer: 64 << 20, env: { ...process.env, EXHUMO_SHARE_TIER: "free" } });
    const vr = checkTree(loadTree(vd), { channel: "viewer" });
    check(sh.status === 0 && vr.ok && vr.carriers.length === 1 && vr.carriers[0].path === "viewer/unkernel/unkernel.wasm.gz", `share viewer bundle: unkernel.wasm.gz ships with the GPL text and the source notices${vr.ok ? "" : `: ${vr.problems.join("; ").slice(0, 300)}`}`);
    rmSync(vd, { recursive: true, force: true });
  }
  if (process.env.SKIP_PACK === "1") console.log("SKIP npm pack and offline consumer install (SKIP_PACK=1)");
  else {
    const pk = join(W, "pack"); mkdirSync(pk, { recursive: true });
    const np = spawnSync(npm, ["pack", "--pack-destination", pk, "--silent"], { cwd: ROOT, encoding: "utf8", shell: process.platform === "win32" });
    const tgz = join(pk, (np.stdout || "").trim().split("\n").pop() || "none.tgz");
    const files = existsSync(tgz) ? [...readTgz(readFileSync(tgz)).keys()] : [];
    check(np.status === 0 && files.includes("node_modules/unkernel/dist/unkernel.wasm") && files.includes("engine/gpl/GPL-SOURCE.md") && files.includes("engine/patches/series") && !files.some((f) => /virgl\.wasm|kwvk-naga\.wasm|engine\/upstream\//.test(f)),
      `npm pack: the fork is bundled (node_modules/unkernel), with engine/gpl and engine/patches; no renderer wasm, no upstream tarball (${files.length} files)`);
    const nr = existsSync(tgz) ? checkTree(loadTree(tgz), { channel: "npm" }) : { ok: false, problems: ["no tarball"], carriers: [] };
    check(nr.ok && nr.carriers.length === 1, `npm package: GPL check passes (${nr.carriers.map((c) => c.path).join(", ")})${nr.ok ? "" : `: ${nr.problems.join("; ")}`}`);
    // a consumer installs the package offline: unkernel comes from the bundle, already the fork (npm 11 runs no
    // dependency install scripts by default, so nothing may rely on postinstall there)
    const cd = join(W, "consumer"); mkdirSync(cd, { recursive: true }); writeFileSync(join(cd, "package.json"), '{"name":"consumer","version":"1.0.0","private":true}');
    const ci = spawnSync(npm, ["install", "--offline", "--no-audit", "--no-fund", "--ignore-scripts", tgz], { cwd: cd, encoding: "utf8", shell: process.platform === "win32" });
    const cu = join(cd, "node_modules/exhumo/node_modules/unkernel");
    const vc = existsSync(cu) ? A.verifyTree(A.readTree(cu)) : ["not installed"];
    check(ci.status === 0 && !vc.length, `offline consumer install (--ignore-scripts): the bundled engine is exactly the fork${ci.status ? `: ${ci.stderr.slice(-300)}` : vc.length ? `: ${vc.slice(0, 3)}` : ""}`);
    const doc = spawnSync(process.execPath, [join(cd, "node_modules/exhumo/bin/exhumo.mjs"), "doctor", "--json"], { cwd: cd, encoding: "utf8" });
    let rows = []; try { rows = JSON.parse(doc.stdout).checks; } catch {}
    check(rows.find((r) => r.name === "unkernel")?.ok === true && rows.find((r) => r.name === "leak fix")?.ok === true, `exhumo doctor in the consumer: unkernel pinned, fork verified (${rows.find((r) => r.name === "leak fix")?.detail})`);
    rmSync(cd, { recursive: true, force: true }); rmSync(pk, { recursive: true, force: true });
  }
  const git = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" });
  if (git.status === 0) {
    const t = new Map(git.stdout.split("\0").filter(Boolean).filter((f) => existsSync(join(ROOT, f))).map((f) => [f, join(ROOT, f)]));
    const rr = checkTree(t, { channel: "repo" });
    check(rr.ok && rr.carriers.some((c) => c.path.startsWith("engine/upstream/") && c.kind === "engine"), `git repository snapshot (tracked files): the vendored tarball holds the kernel wasm with its GPL text, no renderer${rr.ok ? "" : `: ${rr.problems.join("; ").slice(0, 300)}`}`);
    // the history: commits before the stripped re-pack hold upstream's full tarball (renderers included). Reported, not
    // failed here: publishing with history needs a decision (rewrite it, or a fresh repository from the snapshot)
    const h = checkHistory(ROOT);
    const tracked = new Set(t.keys());
    check(!h.problems.some((p) => tracked.has(p.path.split("!/")[0])), `git history: ${h.scanned} candidate blobs scanned; ${h.problems.length ? `${h.problems.length} renderer copies in earlier commits (${[...new Set(h.problems.flatMap((p) => p.commits))].join(" ")}), none in the current tree: not publishable with this history (docs/licensing.md)` : "no renderer in any commit"}`);
  }
}

// ---- 9. upstream watch (report only)
{
  const up = readTgz(readFileSync(A.upstreamTarball()));
  const same = compare(up);
  check(same.patchesApply && same.hash.verdict === "unchanged" && !same.files.changed.length, "upstream watch on the fork's own base: patches apply, hashes unchanged");
  const next = new Map(up); const core = up.get("dist/_chunks/core.mjs"), wasm = up.get("dist/unkernel.wasm");
  next.set("dist/_chunks/core.mjs", { ...core, data: Buffer.from("// new release\n" + core.data.toString("utf8")) });
  const w2 = Buffer.from(wasm.data); w2[w2.length - 1] ^= 1; next.set("dist/unkernel.wasm", { ...wasm, data: w2 });
  const rel = compare(next);
  check(rel.patchesApply && /offsets 1/.test(rel.patches[0].detail) && rel.hash.verdict === "changes", `a release with shifted host code and another kernel: patches apply with offsets, hashes: ${rel.hash.verdict}`);
  const js = new Map(up); const node = up.get("dist/_chunks/node.mjs");
  js.set("dist/_chunks/node.mjs", { ...node, data: Buffer.from(node.data.toString("utf8").replaceAll("#v(){let e=performance.now();", "#w(){let e=performance.now();")) });
  const rj = compare(js);
  check(!rj.patchesApply && rj.patches.find((p) => p.name.startsWith("0003")).state === "CONFLICT" && rj.hash.verdict === "unknown", "a release whose minified JIT host changed: 0003 conflicts, hash verdict unknown (measure)");
  const t = join(W, "rel.tgz"); writeFileSync(t, writeTgz(next));
  const cli = spawnSync(process.execPath, [join(ROOT, "tools/upstream-watch.mjs"), "--tarball", t, "--json"], { encoding: "utf8", maxBuffer: 16 << 20 });
  let j = null; try { j = JSON.parse(cli.stdout); } catch {}
  check(cli.status === 1 && j?.hash?.verdict === "changes" && !A.verifyTree(A.readTree(Engine.sdkDir())).length, "tools/upstream-watch.mjs --tarball: report (exit 1: hashes would change), the installed fork untouched");
}

rmSync(W, { recursive: true, force: true });
console.log(`\nengine: ${n - failures}/${n} passed`);
process.exit(failures ? 1 : 0);
