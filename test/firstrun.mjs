// First-run tests (no network, no guest runs): the Node.js gate of bin/exhumo.mjs (finding a Node.js 24, the
// verified download from a local fake nodejs.org, when it may download), `exhumo setup go` against a local fake
// go.dev, the "no Go" instructions, and the result block / console display of replay, gallery replay and hunt.
// Run: node test/firstrun.mjs   (an old Node.js for the end-to-end gate checks: /opt/node22/bin/node, /usr/bin/node
// when it is older than 24, or EXHUMO_TEST_OLD_NODE)
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, chmodSync, symlinkSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { spawnSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import * as NG from "../lib/node-gate.mjs";
import { pickGoRelease, setupGo, goTarget } from "../lib/setup.mjs";
import { goInstallHint, selectGo, listSdks } from "../lib/gosdk.mjs";
import { displayLines, firstFailure, consoleSection, exitText, isEngineLine } from "../lib/console.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BIN = join(ROOT, "bin", "exhumo.mjs");
let failures = 0, n = 0;
const check = (c, msg) => { n++; console.log(`${c ? "PASS" : "FAIL"} ${msg}`); if (!c) failures++; };
const W = mkdtempSync(join(process.env.EXHUMO_TEST_TMP || tmpdir(), "exhumo-firstrun-"));
const sha = (b) => createHash("sha256").update(b).digest("hex");
const rejects = async (p, re) => { try { await p; return false; } catch (e) { return re.test(e.message); } };
// a fake node: a shell script that answers -p process.versions.node with a version (and records that it ran)
const fakeNode = (p, version, ran = null) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, `#!/bin/sh\n${ran ? `echo ran >> '${ran}'\n` : ""}echo ${version}\n`); chmodSync(p, 0o755); return p; };
const tarGz = (dir, name, out) => { const r = spawnSync("tar", ["-czf", out, "-C", dir, name]); if (r.status) throw new Error(`tar: ${r.stderr}`); return readFileSync(out); };
// a child that talks to this process's fake server: spawnSync would block the server
const run = (cmd, args, o) => new Promise((ok) => { const c = spawn(cmd, args, { ...o, stdio: ["ignore", "pipe", "pipe"] }); let stdout = "", stderr = ""; c.stdout.on("data", (b) => (stdout += b)); c.stderr.on("data", (b) => (stderr += b)); c.on("close", (status) => ok({ status, stdout, stderr })); });
const OLD = [process.env.EXHUMO_TEST_OLD_NODE, "/opt/node22/bin/node", "/usr/bin/node"].filter(Boolean).find((p) => existsSync(p) && NG.majorOf(NG.probeNode(p)) < 24 && NG.majorOf(NG.probeNode(p)) >= 16);
const N24 = process.execPath; // these tests run on Node.js 24

// a local fake mirror: path -> Buffer | string | function(req) -> Buffer
function serve(routes) {
  const hits = [];
  const srv = createServer((req, res) => {
    hits.push(req.url);
    const r = routes[req.url];
    if (r === undefined) { res.writeHead(404); res.end("not found"); return; }
    const body = Buffer.from(typeof r === "function" ? r(req) : r);
    res.writeHead(200, { "content-length": body.length }); res.end(body);
  });
  return new Promise((ok) => srv.listen(0, "127.0.0.1", () => ok({ url: `http://127.0.0.1:${srv.address().port}`, hits, close: () => new Promise((c) => srv.close(c)) })));
}

// ---- syntax: the bin and the gate run on old Node.js (ES2020: no top-level await, ??=, ||=, &&=, .at(), #private)
for (const f of [BIN, join(ROOT, "lib/node-gate.mjs")]) {
  const src = readFileSync(f, "utf8").replace(/\/\/.*$/gm, "").replace(/`(?:[^`\\]|\\.)*`|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, '""');
  const bad = [/\?\?=/, /\|\|=/, /&&=/, /\.at\(/, /\bObject\.hasOwn\b/, /\bstructuredClone\b/, /#[a-zA-Z_]\w*\s*[=(;]/].filter((re) => re.test(src));
  check(!bad.length, `${f.slice(ROOT.length)}: ES2020 only (no ${bad.map(String).join(" ") || "newer syntax"})`);
}
if (OLD) {
  const r = spawnSync(OLD, ["--input-type=module", "-e", `import(${JSON.stringify(join(ROOT, "lib/node-gate.mjs"))}).then((m) => console.log(typeof m.resolveNode))`], { encoding: "utf8" });
  check(r.stdout.trim() === "function", `the gate loads on ${NG.probeNode(OLD)} (${OLD})`);
} else console.log("SKIP old Node.js checks (no Node.js < 24 found; set EXHUMO_TEST_OLD_NODE)");

// ---- finding a Node.js 24 already on the machine
{
  const H = join(W, "home1"), P = join(W, "path1");
  fakeNode(join(H, ".nvm/versions/node/v22.1.0/bin/node"), "22.1.0");
  fakeNode(join(H, ".nvm/versions/node/v24.3.0/bin/node"), "24.3.0");
  fakeNode(join(H, ".nvm/versions/node/v25.0.1/bin/node"), "25.0.1");
  fakeNode(join(H, ".local/share/fnm/node-versions/v24.1.0/installation/bin/node"), "24.1.0");
  fakeNode(join(H, ".volta/tools/image/node/24.2.0/bin/node"), "24.2.0");
  fakeNode(join(H, ".asdf/installs/nodejs/24.0.5/bin/node"), "24.0.5");
  fakeNode(join(P, "node24"), "24.9.9");
  fakeNode(join(P, "node"), "22.9.9");
  fakeNode(join(H, ".exhumo/node/v24.8.0-linux-x64/bin/node"), "24.8.0"); // no .exhumo-verified: never used
  const env = { HOME: H, PATH: P, N_PREFIX: join(W, "no-n") };
  const c = NG.nodeCandidates({ env, platform: "linux" });
  const idx = (s) => c.findIndex((x) => x.path.includes(s));
  check(idx("v25.0.1") >= 0 && idx("v25.0.1") < idx("v24.3.0") && idx("v22.1.0") < 0, "nvm: newest first, versions older than 24 are not even started");
  check(idx("fnm") > idx("nvm") && idx("volta") > idx("fnm") && idx("asdf") > idx("volta") && idx("node24") > idx("asdf"), "order: nvm, fnm, volta, asdf, ..., node24 on the PATH");
  check(idx("v24.8.0-linux-x64") < 0, "~/.exhumo/node: only verified downloads (.exhumo-verified) are candidates");
  const f = NG.findNode({ env, platform: "linux", self: "/nope" });
  check(f.path === join(H, ".nvm/versions/node/v25.0.1/bin/node") && f.version === "25.0.1" && f.source === "nvm", `findNode: ${f.path} (${f.source})`);
  const g = NG.findNode({ env: { HOME: join(W, "empty-home"), PATH: P, N_PREFIX: join(W, "no-n") }, platform: "linux", self: "/nope" });
  check(g.path === join(P, "node24") && g.version === "24.9.9", "findNode: node24 on the PATH");
  const old = fakeNode(join(W, "old/node"), "20.11.0");
  const e = NG.findNode({ env: { HOME: join(W, "empty-home"), PATH: P, EXHUMO_NODE: old, N_PREFIX: join(W, "no-n") }, platform: "linux", self: "/nope" });
  check(e.path === join(P, "node24") && e.skipped.length === 1 && e.skipped[0].version === "20.11.0", "EXHUMO_NODE older than 24: skipped (and said), the search goes on");
  const x = NG.findNode({ env: { HOME: join(W, "empty-home"), PATH: join(W, "old"), N_PREFIX: join(W, "no-n") }, platform: "linux", self: "/nope" });
  check(x.path === null, "nothing 24+: findNode -> null");
}

// ---- when the gate may download: asks on a terminal, --yes accepts, never in CI unless EXHUMO_NODE_AUTO=1
{
  const none = () => ({ path: null, skipped: [] });
  let installs = 0;
  const install = async () => { installs++; return { path: N24, version: process.versions.node, dir: dirname(dirname(N24)) }; };
  const stdin = (answer) => Readable.from([answer]);
  const sink = { out: "", write(s) { this.out += s; return true; } };
  const run = (o) => NG.resolveNode(Object.assign({ version: "22.11.0", find: none, install, platform: "linux", arch: "x64", stderr: sink, interactive: false, env: { HOME: W } }, o));
  check((await run({ version: "24.0.0" })).action === "run", "Node.js 24: nothing to do");
  let r = await run({});
  check(r.action === "fail" && r.code === 4 && /needs Node\.js 24 or later/.test(r.message) && /--yes/.test(r.message) && /nvm install 24/.test(r.message) && installs === 0, "no terminal, no --yes: no download; exit 4 says --yes, nvm install 24, EXHUMO_NODE");
  r = await run({ argv: ["--yes", "doctor"] });
  check(r.action === "reexec" && installs === 1 && /downloaded and verified/.test(r.note), "--yes: downloads, then re-executes with one line");
  r = await run({ argv: ["hunt", "x", "--", "--yes"] });
  check(r.action === "fail" && installs === 1, "--yes after -- is the program's, not exhumo's");
  r = await run({ env: { HOME: W, CI: "true" }, argv: ["--yes", "doctor"] });
  check(r.action === "fail" && installs === 1 && /In CI exhumo never downloads/.test(r.message) && /setup-node/.test(r.message), "CI: never downloads, even with --yes");
  r = await run({ env: { HOME: W, GITHUB_ACTIONS: "true", EXHUMO_NODE_AUTO: "1" } });
  check(r.action === "reexec" && installs === 2, "CI with EXHUMO_NODE_AUTO=1: downloads");
  r = await run({ env: { HOME: W, EXHUMO_NODE_AUTO: "0" }, argv: ["--yes"] });
  check(r.action === "fail" && installs === 2, "EXHUMO_NODE_AUTO=0: never downloads");
  sink.out = ""; r = await run({ interactive: true, stdin: stdin("n\n") });
  check(r.action === "fail" && installs === 2 && /\[Y\/n\]/.test(sink.out) && /SHASUMS256/.test(sink.out) && /declined/.test(r.message), "terminal: asks first; 'n' declines");
  r = await run({ interactive: true, stdin: stdin("\n") });
  check(r.action === "reexec" && installs === 3, "terminal: Enter accepts");
  r = await run({ find: () => ({ path: "/x/node", version: "24.1.0", source: "nvm", skipped: [] }), env: { HOME: "/home/user" } });
  check(r.action === "reexec" && r.node === "/x/node" && installs === 3 && r.note === "exhumo: Node.js v22.11.0 is too old for the engine; running with Node.js v24.1.0 (/x/node)", "a Node.js 24 on the machine: re-exec, no download, one line");
  r = await run({ env: { HOME: W, __EXHUMO_REEXEC: "1" } });
  check(r.action === "fail" && installs === 3, "a re-executed process that is still old: exit 4, no loop");
  check(NG.nodeTarget("darwin", "arm64").os === "darwin" && NG.nodeTarget("win32", "x64").ext === "zip" && NG.nodeTarget("linux", "arm64").ext === "tar.gz" && NG.nodeTarget("freebsd", "x64") === null, "nodejs.org platform names");
  check(NG.isCI({ CI: "1" }) && !NG.isCI({ CI: "false" }) && NG.isCI({ BUILDKITE: "true" }) && !NG.isCI({}), "CI detection");
}

// ---- the verified download, from a local fake nodejs.org (fixture SHASUMS256.txt)
{
  const ver = "24.99.1", name = `node-v${ver}-linux-x64`, file = `${name}.tar.gz`;
  const S = join(W, "src-node"); const ran = join(W, "ran.txt");
  fakeNode(join(S, name, "bin", "node"), ver, ran);
  const good = tarGz(S, name, join(W, file));
  writeFileSync(join(S, name, "bin", "node"), `#!/bin/sh\necho tampered >> '${ran}'\necho ${ver}\n`);
  const bad = tarGz(S, name, join(W, "bad.tgz"));
  const sums = [`${"0".repeat(64)}  node-v${ver}-darwin-arm64.tar.gz`, `${sha(good)}  ${file}`, `${"1".repeat(64)}  node-v24.1.0-linux-x64.tar.gz`, `${"2".repeat(64)}  node-v${ver}-linux-x64.tar.xz`].join("\n") + "\n";
  check(JSON.stringify(NG.pickNodeRelease(sums, NG.nodeTarget("linux", "x64"))) === JSON.stringify({ version: ver, file, sha256: sha(good) }), "SHASUMS256.txt: the newest 24.x archive for the platform");
  let body = good;
  const srv = await serve({ "/latest-v24.x/SHASUMS256.txt": sums, [`/v${ver}/${file}`]: () => body });
  const H = join(W, "dl-home"), env = { HOME: H, EXHUMO_NODE_MIRROR: srv.url, PATH: "/usr/bin:/bin" };
  const r = await NG.installNode({ env, platform: "linux", arch: "x64" });
  const rec = JSON.parse(readFileSync(join(r.dir, ".exhumo-verified"), "utf8"));
  check(r.path === join(H, ".exhumo", "node", `v${ver}-linux-x64`, "bin", "node") && r.version === ver && rec.sha256 === sha(good) && rec.url === `${srv.url}/v${ver}/${file}`, `installNode: ${r.path.slice(W.length)} with its .exhumo-verified record`);
  check(!existsSync(ran) && readdirSync(join(H, ".exhumo", "node")).every((d) => !d.startsWith(".download-")), "nothing ran during the install; no download left behind");
  check(NG.findNode({ env: { HOME: H, PATH: "/nonexistent" }, platform: "linux", self: "/nope" }).path === r.path, "next run: the verified download is found, not downloaded again");
  // a tampered archive (its SHA-256 is not the published one): deleted, never unpacked or run
  rmSync(join(H, ".exhumo"), { recursive: true, force: true }); rmSync(ran, { force: true }); body = bad;
  check(await rejects(NG.installNode({ env, platform: "linux", arch: "x64" }), /is not the published .*deleted, nothing was unpacked or run/), "a tampered archive: refused");
  check(!existsSync(join(H, ".exhumo", "node", `v${ver}-linux-x64`)) && !existsSync(ran) && readdirSync(join(H, ".exhumo", "node")).length === 0, "... nothing installed, nothing ran, nothing left");
  check(await rejects(NG.request("http://example.invalid/x"), /refusing http:/), "plain http is refused (except loopback), before any connection");
  check(await rejects(NG.installNode({ env: { ...env, EXHUMO_NODE_MIRROR: `${srv.url}/nowhere` }, platform: "linux", arch: "x64" }), /HTTP 404/), "a mirror without the release: a clear error");
  body = good; rmSync(join(H, ".exhumo"), { recursive: true, force: true });

  // end to end on an old Node.js: bin/exhumo.mjs --yes downloads from the fake mirror, verifies, re-executes
  if (OLD) {
    // the archive's node: a wrapper around this Node.js 24, so the re-executed command really runs
    const S2 = join(W, "src-node2"); mkdirSync(join(S2, name, "bin"), { recursive: true });
    writeFileSync(join(S2, name, "bin", "node"), `#!/bin/sh\nexec '${N24}' "$@"\n`); chmodSync(join(S2, name, "bin", "node"), 0o755);
    const real = tarGz(S2, name, join(W, "real.tgz"));
    const srv2 = await serve({ "/latest-v24.x/SHASUMS256.txt": `${sha(real)}  ${file}\n`, [`/v${ver}/${file}`]: real });
    const H2 = join(W, "e2e-home"); mkdirSync(H2);
    const base = { HOME: H2, PATH: `${dirname(OLD)}:/usr/bin:/bin`, EXHUMO_NODE_MIRROR: srv2.url, EXHUMO_NODE: "", CI: "", GITHUB_ACTIONS: "", NO_PROXY: "*" };
    const env2 = Object.fromEntries(Object.entries({ ...process.env, ...base }).filter(([k, v]) => v !== "" && !/^(npm_|NVM_|FNM_|VOLTA_|ASDF_)/.test(k)));
    const a = await run(OLD, [BIN, "--version"], { env: env2 });
    check(a.status === 4 && /no Node\.js 24 was found/.test(a.stderr) && /exhumo --yes <command>/.test(a.stderr) && !srv2.hits.length, `${NG.probeNode(OLD)}, no terminal, no --yes: exit 4 and how to fix it, nothing downloaded`);
    const b = await run(OLD, [BIN, "--yes", "--version"], { env: env2 });
    check(b.status === 0 && b.stdout.trim() === JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version && /downloaded and verified \(SHASUMS256\) into ~\/\.exhumo\/node\/v24\.99\.1-linux-x64/.test(b.stderr), `--yes: downloaded, verified and re-executed (${b.stderr.trim().split("\n").pop()})`);
    const c = await run(OLD, [BIN, "--version"], { env: env2 });
    check(c.status === 0 && c.stderr.trim().split("\n").length === 1 && /too old for the engine; running with Node\.js v\d+.*~\/\.exhumo\/node\/v24\.99\.1-linux-x64\/bin\/node/.test(c.stderr) && srv2.hits.length === 2, `next run: one line, no download (${c.stderr.trim()})`);
    const d = await run(OLD, [BIN, "--version"], { env: { ...env2, CI: "true", HOME: join(W, "ci-home") } });
    check(d.status === 4 && /In CI exhumo never downloads/.test(d.stderr) && srv2.hits.length === 2, "CI: exit 4, nothing downloaded");
    // a Node.js 24 in nvm's directory: used without any download
    const H3 = join(W, "nvm-home"); mkdirSync(join(H3, ".nvm/versions/node", `v${process.versions.node}`, "bin"), { recursive: true });
    symlinkSync(N24, join(H3, ".nvm/versions/node", `v${process.versions.node}`, "bin", "node"));
    const e = await run(OLD, [BIN, "doctor", "--json"], { encoding: "utf8", env: { ...env2, HOME: H3 } });
    let j = null; try { j = JSON.parse(e.stdout); } catch {}
    const nodeRow = j?.checks?.find((x) => x.name === "node");
    check(nodeRow?.ok === true && /picked automatically: the default node is v\d+/.test(nodeRow.detail) && new RegExp(`running with Node\\.js v${process.versions.node} \\(~/\\.nvm/versions/node/v${process.versions.node}/bin/node\\)`).test(e.stderr), `nvm's Node.js 24 found and used: ${e.stderr.trim()}`);
    await srv2.close();
  }
  await srv.close();
}

// ---- Go: how to get it, and exhumo setup go from a local fake go.dev
{
  check(/brew install go/.test(goInstallHint("darwin")) && /go\.dev\/dl/.test(goInstallHint("darwin")) && /winget install GoLang\.Go/.test(goInstallHint("win32")) && /go\.dev\/dl.*tar -C \/usr\/local/.test(goInstallHint("linux")) && [goInstallHint("darwin"), goInstallHint("linux"), goInstallHint("win32")].every((h) => /exhumo setup go/.test(h) && /shared capsule needs no Go/.test(h)), "no Go: brew / go.dev / winget per platform, exhumo setup go, and replay needs no Go");
  const E = { HOME: join(W, "nogo-home"), PATH: join(W, "no-bin"), EXHUMO_HOME: join(W, "nogo-home", ".exhumo") };
  const M = join(W, "mod"); mkdirSync(M, { recursive: true }); writeFileSync(join(M, "go.mod"), "module x\n\ngo 1.22\n");
  const N = join(W, "mod-nogo"); mkdirSync(N, { recursive: true }); writeFileSync(join(N, "go.mod"), "module y\n");
  let msg = ""; try { selectGo(undefined, M, { env: E }); } catch (e) { msg = e.message; }
  check(/^Go is not installed/.test(msg) && /go 1\.22 or newer/.test(msg) && /exhumo setup go/.test(msg) && !/go install golang\.org\/dl/.test(msg), "build/flaky without any Go: says how to get it (not `go install`, which needs Go)");
  msg = ""; try { selectGo(undefined, N, { env: E }); } catch (e) { msg = e.message; }
  check(/^Go is not installed/.test(msg), "... also for a go.mod without a go line");
  const list = [{ version: "go1.99.2", stable: true, files: [{ filename: "go1.99.2.linux-amd64.tar.gz", os: "linux", arch: "amd64", kind: "archive", sha256: "", size: 1 }] },
    { version: "go1.99.1", stable: true, files: [] }, { version: "go1.100rc1", stable: false, files: [] }];
  const S = join(W, "src-go"); mkdirSync(join(S, "go", "bin"), { recursive: true });
  writeFileSync(join(S, "go", "VERSION"), "go1.99.2\ntime 2026-01-01T00:00:00Z\n");
  writeFileSync(join(S, "go", "bin", "go"), "#!/bin/sh\necho go1.99.2\n"); chmodSync(join(S, "go", "bin", "go"), 0o755);
  const tgz = tarGz(S, "go", join(W, "go.tgz"));
  list[0].files[0].sha256 = sha(tgz); list[0].files[0].size = tgz.length;
  list[0].files.push({ filename: "go1.99.2.darwin-arm64.tar.gz", os: "darwin", arch: "arm64", kind: "archive", sha256: "3".repeat(64) }, { filename: "go1.99.2.linux-amd64.src.tar.gz", os: "", arch: "", kind: "source", sha256: "4".repeat(64) });
  check(pickGoRelease(list, goTarget("linux", "x64")).filename === "go1.99.2.linux-amd64.tar.gz" && pickGoRelease(list, goTarget("darwin", "arm64")).sha256 === "3".repeat(64) && pickGoRelease(list, goTarget("win32", "x64")) === null, "go.dev release list: the archive for the platform");
  let body = tgz;
  const srv = await serve({ "/?mode=json": JSON.stringify(list), "/go1.99.2.linux-amd64.tar.gz": () => body });
  const env = { ...E, EXHUMO_GO_MIRROR: srv.url };
  const r = await setupGo({ env, platform: "linux", arch: "x64" });
  check(r.version === "go1.99.2" && r.root === join(E.EXHUMO_HOME, "go", "go1.99.2") && existsSync(join(r.root, ".exhumo-verified")) && !r.already, `setup go: ${r.version} in ~/.exhumo/go (verified)`);
  check(listSdks(env)[0]?.root === r.root, "... where exhumo's SDK lookup finds it");
  const sel = selectGo(undefined, N, { env }), sel2 = selectGo(undefined, M, { env });
  check(sel.root === r.root && sel.source === "sdk" && sel2.root === r.root && sel2.source === "go.mod", "no go on the PATH: build uses the installed SDK (with or without a go line in go.mod)");
  check((await setupGo({ env, platform: "linux", arch: "x64" })).already === true, "setup go again: already installed, nothing downloaded");
  rmSync(r.root, { recursive: true, force: true }); body = Buffer.from("not the archive");
  check(await rejects(setupGo({ env, platform: "linux", arch: "x64" }), /is not the published/) && !existsSync(r.root), "a Go archive whose SHA-256 is not go.dev's: refused, nothing installed");
  await srv.close();
}

// ---- display: the result block first, engine lines hidden from the console (the raw output, and the hash, untouched)
{
  const grpc = ["init: lo up", "start 1 1 4", "graceful deadline passed: calling Stop()", "panic: send on closed channel", "", "goroutine 25 [running]:",
    "google.golang.org/grpc.(*Server).serveStreams.func2(0x400022f200)", "\tgoogle.golang.org/grpc@v1.60.0/server.go:1021 +0x118",
    "google.golang.org/grpc/internal/transport.(*http2Server).operateHeaders(0x40000d0ea0, {0x5baf18, 0x4000117290}, 0x40002324b0, 0x40001172c0)", "\tgoogle.golang.org/grpc@v1.60.0/internal/transport/http2_server.go:603 +0x20e4",
    "", "KA_DONE status=512", "[   11.397910] reboot: Power down", ""].join("\r\n");
  const d = displayLines(grpc);
  check(d[0] === "start 1 1 4" && !d.some((l) => /KA_DONE|reboot: Power down|^init: lo up$|\r/.test(l)) && d.includes("panic: send on closed channel") && d[d.length - 1].includes("http2_server.go:603"), "display: KA_DONE, kernel messages and init: lo up hidden, CRs gone, program lines kept");
  check(isEngineLine("[    0.000000] Booting Linux") && !isEngineLine("[test] my own log line") && !isEngineLine("init: chdir /src failed") && !isEngineLine("KA_DONE is my variable"), "engine lines: only the engine's (a program's [tag] lines and init errors stay)");
  const f = firstFailure(grpc);
  check(f.line === "panic: send on closed channel" && f.at === "google.golang.org/grpc@v1.60.0/server.go:1021" && f.func === "google.golang.org/grpc.(*Server).serveStreams.func2", `first failure: ${f.line} at ${f.at} (${f.func})`);
  const t = firstFailure("init: lo up\n--- FAIL: TestGetDialsOnce (0.03s)\n    registry_test.go:21: round 14: dialed 2 times, want 1\nFAIL\nKA_DONE status=256\n");
  check(t.line === "--- FAIL: TestGetDialsOnce: round 14: dialed 2 times, want 1" && t.at === "registry_test.go:21", "first failure of a failing Go test: its message and file:line");
  const p = firstFailure("panic: boom [recovered]\n\tpanic: boom\n\ngoroutine 7 [running]:\ntesting.tRunner.func1.2({0x1, 0x2})\n\t/usr/local/go/src/testing/testing.go:1632 +0x1bc\npanic({0x1, 0x2})\n\t/usr/local/go/src/runtime/panic.go:770 +0x124\nexample.com/x.TestY(0x4000)\n\t/src/x/y_test.go:12 +0x30\n");
  check(p.at === "/src/x/y_test.go:12" && p.func === "example.com/x.TestY", "first failure: runtime and testing frames skipped");
  const race = firstFailure("==================\nWARNING: DATA RACE\nWrite at 0x00c000012345 by goroutine 8:\n  example.com/x.(*R).Get()\n      /src/x/r.go:40 +0x44\n");
  check(race.line === "WARNING: DATA RACE" && race.at === "/src/x/r.go:40" && race.func === "example.com/x.(*R).Get", "first failure of a data race");
  check(firstFailure("thread 'main' panicked at src/main.rs:5:9:\nboom\n").at === "src/main.rs:5", "first failure of a Rust panic");
  check(firstFailure("all good\nKA_DONE status=0\n") === null && exitText(512) === "exit 2" && exitText(9) === "killed by signal 9" && exitText(null) === null, "no failure; wait status -> exit code");
  const all = consoleSection(grpc, { fail: true, file: "out/seed-138.txt" });
  check(all.shown === "all" && /--- guest console ---\nstart 1 1 4\n/.test(all.body) && /raw: out\/seed-138\.txt/.test(all.head), "a short failing run: its whole console after the block, raw file named");
  const long = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n") + "\nKA_DONE status=0\n";
  const tl = consoleSection(long, { fail: false, file: "f.txt" }), tf = consoleSection(long, { fail: true, file: "f.txt" }), ta = consoleSection(long, { all: true, file: "f.txt" });
  check(tl.shown === "tail" && tf.shown === "tail" && /last 10 of 200 lines ---\nline 190\n/.test(tl.body) && /--console/.test(tl.head) && ta.shown === "all" && ta.body.split("\n").length === 204, "a long run, passing or failing: its tail and the file; --console: all of it");
  check(consoleSection("init: lo up\nKA_DONE status=0\n", { file: "f" }).shown === "none", "no program output: said so");
  // the hash is the engine's, of the raw console: lib/engine.mjs is not touched by the display
  const eng = readFileSync(join(ROOT, "lib/engine.mjs"), "utf8");
  check(eng.includes('const filt = (out) => out.split(/\\r?\\n/).filter((l) => l && !/^\\[|KA_DONE/.test(l));') && !eng.includes("console.mjs"), "the engine's hash input is unchanged (display filtering lives in lib/console.mjs only)");
}

rmSync(W, { recursive: true, force: true });
console.log(`\nfirstrun: ${n - failures}/${n} passed`);
process.exit(failures ? 1 : 0);
