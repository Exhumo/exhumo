// Runtime images (Python, Node.js; lib/rt): fast tests, no network, no guest runs. Run: node test/rt.mjs
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { gzipSync, gunzipSync, deflateRawSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cpioTree, gzMember } from "../lib/rt/rootfs.mjs";
import { tarEntries, applyLayers, parseRef } from "../lib/rt/oci.mjs";
import { zipEntries } from "../lib/rt/zip.mjs";
import { projectFiles } from "../lib/rt/project.mjs";
import { parsePyCommand, pyProgram, pyFilter, addWheel } from "../lib/rt/python.mjs";
import { parseNodeCommand, stripElf, tracePackages, nodeFilter } from "../lib/rt/node.mjs";
import { runtimeOf } from "../lib/rt/image.mjs";
import { rtTests, rtSignature, rtFrames, userFrame, rtSection } from "../lib/rt/testout.mjs";
import { divergence } from "../lib/rt/explain.mjs";
import { parse } from "../lib/args.mjs";
import { imageStartProblem, extractFromInitrd } from "../lib/build.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let failures = 0, n = 0;
const check = (c, msg) => { n++; console.log(`${c ? "PASS" : "FAIL"} ${msg}`); if (!c) failures++; };
const sha = (b) => createHash("sha256").update(b).digest("hex");
const W = mkdtempSync(join(tmpdir(), "exhumo-rt-"));
const has = (cmd, args = ["--version"]) => { try { execFileSync(cmd, args, { stdio: "ignore" }); return true; } catch { return false; } };

// ---- commands: only Python / Node.js test commands take the runtime path; Go commands are untouched
{
  check(runtimeOf(["pytest", "tests/test_x.py::test_y"]) === "python" && runtimeOf(["python", "-m", "pytest", "-k", "a b"]) === "python" && runtimeOf(["python3", "x.py"]) === "python", "runtimeOf: pytest, python -m pytest, python script");
  check(runtimeOf(["node", "--test", "t.js"]) === "node" && runtimeOf(["npx", "jest", "-t", "x"]) === "node" && runtimeOf(["npx", "mocha", "t.js"]) === "node" && runtimeOf(["vitest", "run"]) === "node", "runtimeOf: node --test, npx jest, npx mocha, vitest");
  check(runtimeOf(["go", "test", "./..."]) === null && runtimeOf(["./..."]) === null && runtimeOf(["-test.run", "X"]) === null && runtimeOf([]) === null, "runtimeOf: go test and plain test-binary args stay on the Go path");
  const c = parsePyCommand(["pytest", "tests/a.py::t", "-x"]); const p = pyProgram(c, "3.12");
  check(p.argv[0] === "/usr/local/bin/python3.12" && p.argv.slice(1, 7).join(" ") === "-m pytest -p exhumo_pytest -p no:cacheprovider" && p.argv.slice(-2).join(" ") === "tests/a.py::t -x" && p.env.PYTHONUNBUFFERED === "1" && p.env.EXHUMO_READY === "pytest", "pytest argv: interpreter, the exhumo plugin (fork marker after collection), the user's args last");
  check(pyProgram(parsePyCommand(["python", "s.py", "a b"]), "3.13").argv.join("|") === "/usr/local/bin/python3.13|s.py|a b" && pyProgram(parsePyCommand(["python", "s.py"]), "3.13").env.EXHUMO_READY === "start", "plain python script: marker at start-up; arguments with spaces kept whole");
  check(parseNodeCommand(["npx", "jest", "-t", "x"]).kind === "jest" && parseNodeCommand(["node", "--test", "a.js"]).kind === "node-test" && parseNodeCommand(["node", "a.js"]).kind === "node", "parseNodeCommand: runners");
  const a = parse(["flaky", "--env", "A=1", "--env", "B=x y", "--boot", "--", "pytest"]);
  check(JSON.stringify(a.opt.env) === JSON.stringify(["A=1", "B=x y"]) && a.opt.boot === true && a.rest[0] === "pytest", "args: --env is repeatable, --boot is a flag");
}

// ---- layers: cpio of a tree is canonical, gzip members are fixed; concatenated members are one initrd
{
  const t1 = new Map([["b/x.txt", { type: "file", mode: 0o644, data: Buffer.from("x") }], ["a", { type: "dir" }], ["b/l", { type: "symlink", link: "x.txt" }], ["run", { type: "file", mode: 0o755, data: Buffer.from("#!") }]]);
  const t2 = new Map([...t1.entries()].reverse());
  check(cpioTree(t1).equals(cpioTree(t2)), "cpioTree: bytes do not depend on insertion order");
  const raw = cpioTree(t1).toString("latin1");
  check(raw.indexOf("a\0") < raw.indexOf("b\0") && raw.indexOf("b\0") < raw.indexOf("b/l\0") && raw.includes("0000A1FF") && raw.includes("000081ED") && raw.endsWith("TRAILER!!!\0\0\0\0\0\0\0\0".slice(0, raw.length - raw.lastIndexOf("TRAILER!!!"))), "cpioTree: parents first, symlink mode 0120777, exec bit 0755");
  const g = gzMember(cpioTree(t1));
  check(g.readUInt32LE(4) === 0 && g[9] === 3, "gzip member: mtime 0, OS byte 3");
  const two = Buffer.concat([g, gzMember(cpioTree(new Map([["c", { type: "file", mode: 0o644, data: Buffer.from("c") }]])))]);
  check(gunzipSync(two).toString("latin1").split("TRAILER!!!").length === 3, "an image is two concatenated gzip'd newc archives (base layer ++ application layer)");
  // the start check reads /prog from the application layer, past the runtime layer's trailer (a later entry wins)
  const elf = Buffer.alloc(64); elf.writeUInt32BE(0x7f454c46, 0); elf.writeUInt16LE(183, 18);
  const base = gzMember(cpioTree(new Map([["usr/lib/x", { type: "file", mode: 0o644, data: Buffer.from("x") }], ["prog", { type: "file", mode: 0o755, data: Buffer.alloc(0) }]])));
  const app = gzMember(cpioTree(new Map([["prog", { type: "file", mode: 0o755, data: elf }]])));
  const img = join(W, "layered.cpio.gz"); writeFileSync(img, Buffer.concat([base, app]));
  const one = join(W, "base-only.cpio.gz"); writeFileSync(one, base);
  check(imageStartProblem(img) === null && extractFromInitrd(img, "prog").equals(elf) && imageStartProblem(one) === "/prog is an empty file", "layered image: /prog is found in the application layer (the last entry of that name wins)");
}

// ---- OCI: refs, tar (pax long names, hard links), whiteouts
{
  const r = parseRef("python:3.12-alpine@sha256:abc"), r2 = parseRef("ghcr.io/o/img:1"), r3 = parseRef("node");
  check(r.repo === "library/python" && r.tag === "3.12-alpine" && r.digest === "sha256:abc" && r2.registry === "ghcr.io" && r2.repo === "o/img" && r3.tag === "latest", "parseRef: Docker Hub library images, other registries, pins");
  const hdr = (name, type, data = Buffer.alloc(0), link = "") => {
    const h = Buffer.alloc(512); h.write(name.slice(0, 99)); h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
    h.write(data.length.toString(8).padStart(11, "0") + "\0", 124); h.write("00000000000\0", 136); h[156] = type.charCodeAt(0); h.write(link, 157); h.write("ustar\0", 257); h.write("00", 263);
    h.fill(32, 148, 156); let s = 0; for (const x of h) s += x; h.write(s.toString(8).padStart(6, "0") + "\0 ", 148);
    return Buffer.concat([h, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
  };
  const long = "usr/" + "d".repeat(120) + "/f.py";
  const rec = ` path=${long}\n`; let L = rec.length; while (String(L).length + rec.length !== L) L = String(L).length + rec.length;
  const pax = Buffer.from(`${L}${rec}`);
  const layer1 = gzipSync(Buffer.concat([hdr("etc/a", "0", Buffer.from("A")), hdr("x/PaxHeader", "x", pax), hdr("ignored", "0", Buffer.from("L")), hdr("etc/hard", "1", Buffer.alloc(0), "etc/a"), hdr("gone/f", "0", Buffer.from("g")), Buffer.alloc(1024)]));
  const layer2 = Buffer.concat([hdr("etc/.wh.a", "0"), hdr("gone/.wh..wh..opq", "0"), Buffer.alloc(1024)]);
  const names = [...tarEntries(layer1)].map((e) => e.path);
  check(names.includes(long) && names.includes("etc/hard"), "tar: pax long path names and hard links");
  const fs = applyLayers([layer1, layer2]);
  check(!fs.has("etc/a") && fs.get("etc/hard")?.data?.toString() === "A" && !fs.has("gone/f") && fs.has(long), "OCI whiteouts (.wh.<name>, opaque dirs) applied in layer order; hard links keep their data");
}

// ---- wheels: zip reader, .data folding, metadata noise dropped
{
  const entry = (name, data, method = 8) => {
    const c = method === 8 ? deflateRawSync(data) : data; const nb = Buffer.from(name);
    const loc = Buffer.alloc(30); loc.writeUInt32LE(0x04034b50, 0); loc.writeUInt16LE(method, 8); loc.writeUInt32LE(c.length, 18); loc.writeUInt32LE(data.length, 22); loc.writeUInt16LE(nb.length, 26);
    return { loc: Buffer.concat([loc, nb, c]), name: nb, c, method, size: data.length };
  };
  const es = [entry("pkg/__init__.py", Buffer.from("X = 1\n")), entry("pkg/_c.cpython-312-aarch64-linux-musl.so", Buffer.from("ELF"), 0), entry("pkg-1.0.data/purelib/extra.py", Buffer.from("e")), entry("pkg-1.0.data/scripts/tool", Buffer.from("t")), entry("pkg-1.0.dist-info/RECORD", Buffer.from("r")), entry("pkg-1.0.dist-info/METADATA", Buffer.from("Name: pkg"))];
  let off = 0; const cds = []; const locs = [];
  for (const e of es) { const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(e.method, 10); cd.writeUInt32LE(e.c.length, 20); cd.writeUInt32LE(e.size, 24); cd.writeUInt16LE(e.name.length, 28); cd.writeUInt32LE(off, 42); cds.push(Buffer.concat([cd, e.name])); locs.push(e.loc); off += e.loc.length; }
  const cd = Buffer.concat(cds); const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(es.length, 8); eocd.writeUInt16LE(es.length, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(off, 16);
  const whl = join(W, "pkg-1.0-cp312-cp312-musllinux_1_2_aarch64.whl"); writeFileSync(whl, Buffer.concat([...locs, cd, eocd]));
  check([...zipEntries(readFileSync(whl))].map((e) => e.data.toString()).join(",") === "X = 1\n,ELF,e,t,r,Name: pkg", "zip reader: stored and deflated entries");
  const tree = new Map(); addWheel(tree, "sp", whl);
  check(tree.has("sp/pkg/__init__.py") && tree.has("sp/extra.py") && !tree.has("sp/tool") && !tree.has("sp/pkg-1.0.dist-info/RECORD") && tree.has("sp/pkg-1.0.dist-info/METADATA"), "addWheel: purelib folded into site-packages, scripts and RECORD dropped, METADATA kept");
}

// ---- base layer filters: the runtime only
{
  const f = pyFilter("3.12");
  check(f("usr/local/bin/python3.12", {}) && f("usr/local/lib/python3.12/asyncio/tasks.py", {}) && f("lib/ld-musl-aarch64.so.1", {}) && f("usr/lib/libssl.so.3", {}), "python filter keeps the interpreter, the stdlib, musl and shared libraries");
  check(!f("usr/local/lib/python3.12/test/test_os.py", {}) && !f("usr/local/lib/python3.12/site-packages/pip/__init__.py", {}) && !f("bin/busybox", {}) && !f("usr/lib/libapk.so.3.0.0", {}) && !f("usr/local/include/python3.12/Python.h", {}), "python filter drops the test suite, pip, busybox, apk and headers");
  const g = nodeFilter(); check(g("usr/local/bin/node") && g("usr/lib/libstdc++.so.6") && !g("usr/local/lib/node_modules/npm/index.js") && !g("opt/yarn-v1.22.22/lib/cli.js"), "node filter keeps node and its shared libraries, drops npm and yarn");
}

// ---- ELF strip: drops what the loader never maps, keeps every segment byte
{
  const b = Buffer.alloc(4096); b.writeUInt32BE(0x7f454c46, 0); b[4] = 2; b.writeBigUInt64LE(64n, 32); b.writeBigUInt64LE(3000n, 40); b.writeUInt16LE(56, 54); b.writeUInt16LE(1, 56); b.writeUInt16LE(64, 58); b.writeUInt16LE(5, 60);
  b.writeUInt32LE(1, 64); b.writeBigUInt64LE(0n, 64 + 8); b.writeBigUInt64LE(2000n, 64 + 32); b.fill(7, 200, 2000);
  const s = stripElf(b);
  check(s.length === 2000 && s.subarray(200, 2000).every((x) => x === 7) && s.readBigUInt64LE(40) === 0n && s.readUInt16LE(60) === 0, "stripElf: truncated after the last PT_LOAD byte, section headers cleared");
  check(stripElf(Buffer.from("not an elf")).toString() === "not an elf", "stripElf: non-ELF data unchanged");
}

// ---- project files: git blobs for clean tracked files (CRLF checkouts give the committed bytes), modes from git
if (has("git")) {
  const g = join(W, "proj"); mkdirSync(join(g, "tests"), { recursive: true });
  const G = (...a) => execFileSync("git", a, { cwd: g, stdio: ["ignore", "pipe", "ignore"] });
  G("init", "-q"); writeFileSync(join(g, "tests", "t.py"), "a = 1\nb = 2\n"); writeFileSync(join(g, "run.sh"), "#!/bin/sh\n"); chmodSync(join(g, "run.sh"), 0o755); writeFileSync(join(g, ".gitignore"), "ignored.txt\n.venv/\n");
  G("add", "."); G("update-index", "--chmod=+x", "run.sh"); G("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x");
  const p0 = projectFiles(g);
  writeFileSync(join(g, "tests", "t.py"), "a = 1\r\nb = 2\r\n"); G("config", "core.autocrlf", "true"); // what a Windows checkout looks like
  writeFileSync(join(g, "ignored.txt"), "i"); mkdirSync(join(g, ".venv")); writeFileSync(join(g, ".venv", "x"), "v"); writeFileSync(join(g, "new.py"), "n\n");
  const p1 = projectFiles(g);
  const t1 = p1.files.find((f) => f.rel === "tests/t.py");
  check(p1.source === "git" && t1?.data?.toString() === "a = 1\nb = 2\n", "projectFiles: a tracked file whose work-tree copy differs only by CRLF (core.autocrlf) ships the committed bytes");
  check(p1.files.find((f) => f.rel === "run.sh")?.mode === 0o755 && p1.files.find((f) => f.rel === "new.py")?.mode === 0o644 && !p1.files.some((f) => /ignored|\.venv/.test(f.rel)), "projectFiles: modes from git, untracked files 0644, ignored files and .venv left out");
  writeFileSync(join(g, "tests", "t.py"), "a = 2\n");
  const p2 = projectFiles(g);
  check(p2.files.find((f) => f.rel === "tests/t.py")?.abs && readFileSync(p2.files.find((f) => f.rel === "tests/t.py").abs, "utf8") === "a = 2\n" && p0.files.length + 1 === p1.files.length, "projectFiles: a really modified tracked file ships the work-tree version (the user's fix)");
} else console.log("SKIP projectFiles (no git)");

// ---- test output: names, signatures, frames (pytest, unittest, traceback, node --test, TAP, jest, mocha, vitest)
{
  const py = `@EXHUMO_READY\r\n=================================== FAILURES ===================================\r\n_______________ TestQ.test_full _______________\r\n\r\nself = <x>\r\n\r\n    async def test_full(self):\r\n        q = Q()\r\n>       await close(q)\r\n\r\ntests/test_async.py:96: \r\ntests/test_async.py:20: in close\r\n    assert not _q._sync_mutex.locked()\r\nE   assert not True\r\nE    +  where True = <locked>()\r\n\r\nlib/helper.py:9: AssertionError\r\n=========================== short test summary info ============================\r\nFAILED tests/test_async.py::TestQ::test_full - assert not True\r\n1 failed in 0.31s\r\n`;
  check(rtTests(py).join() === "tests/test_async.py::TestQ::test_full" && rtSignature(py) === "assert not True", "pytest: test id from the short summary, signature from the summary reason");
  const fr = rtFrames(py);
  check(fr.length === 3 && fr[1].func === "close" && fr[0].func === "test_full" && fr[0].code === "await close(q)" && fr[2].file === "lib/helper.py" && fr[2].line === 9, `pytest long format: one frame per entry with its function (${fr.map((f) => `${f.file}:${f.line}:${f.func}`).join(" ")})`);
  const tb = `Exception in thread Thread-1 (work):\nTraceback (most recent call last):\n  File "/usr/local/lib/python3.12/threading.py", line 1075, in _bootstrap_inner\n    self.run()\n  File "/src/p/app.py", line 7, in work\n    d[k] += 1\nKeyError: 'k'\n`;
  check(rtSignature(tb) === "KeyError: 'k'" && userFrame(rtFrames(tb)).file === "/src/p/app.py" && rtFrames(tb)[0].lib === true, "traceback: exception line, innermost project frame, stdlib frames marked lib");
  check(rtTests("FAIL: test_y (pkg.mod.C.test_y)\nERROR: test_z (pkg.mod.C)\n").join() === "pkg.mod.C.test_y,pkg.mod.C.test_z", "unittest: FAIL/ERROR lines");
  const spec = `✔ ok one (1.2ms)\n✖ async hooks (31.5ms)\n  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n\n  500 !== 200\n      at /src/f/test/hooks.test.js:71:16\n      at process.processTicksAndRejections (node:internal/process/task_queues:105:5)\n✖ failing tests:\n\ntest at test/hooks.test.js:13:1\n✖ async hooks (31.5ms)\n`;
  check(rtTests(spec).join() === "async hooks" && rtSignature(spec).startsWith("AssertionError [ERR_ASSERTION]: Expected values") && rtFrames(spec).at(-1).file === "/src/f/test/hooks.test.js" && rtFrames(spec)[0].lib, "node --test spec: failing test, assertion signature, V8 frames innermost last");
  check(rtTests("TAP version 13\nok 1 - a\nnot ok 2 - b c # time=3ms\n").join() === "b c", "TAP: not ok lines");
  check(rtTests("  ● Queue › drains in order\n\n    expect(received).toEqual(expected)\n").join() === "Queue › drains in order", "jest: ● Suite › test");
  check(rtTests("  1 passing\n  1 failing\n\n  1) WebSocket\n       does not re-emit errors:\n     Error: Unexpected code: EPIPE\n").join() === "WebSocket does not re-emit errors" && rtSignature("  1) WebSocket\n       x:\n     Error: Unexpected code: EPIPE\n") === "Error: Unexpected code: EPIPE", "mocha spec: N) suite / test and the error line");
  check(rtTests(" FAIL  test/a.test.ts > queue > drains 12ms\n").join() === "test/a.test.ts > queue > drains", "vitest: FAIL file > suite > test");
  const two = `=== FAILURES ===\n___ TestA.test_one ___\n\n>       assert x\nE       assert 0\n\nt.py:3: AssertionError\n___ TestA.test_two ___\n\nE       KeyError: 'k'\n\nt.py:9: KeyError\n=== short test summary info ===\nFAILED t.py::TestA::test_one - assert 0\nFAILED t.py::TestA::test_two - KeyError: 'k'\n`;
  check(rtSignature(rtSection(two, "t.py::TestA::test_two")) === "KeyError: 'k'" && rtFrames(rtSection(two, "t.py::TestA::test_two"))[0].line === 9 && rtSignature(rtSection(two, "t.py::TestA::test_one")) === "assert 0", "rtSection: each failing test gets its own failure block (signature and frames per test)");
  check(divergence(["a 1", "b 0x7f12", "c"], ["a 2", "b 0x8000", "d"]) === 2, "explain divergence: numbers and addresses masked, first differing line found");
}

// ---- the engine applies runtime patterns only to runtime images (fork marker in the output) and never to Go output
{
  const src = readFileSync(join(ROOT, "lib/engine.mjs"), "utf8");
  check(/const isRt = \(out\) => \/\\n@EXHUMO_READY\\r\?\\n\/\.test\(out\)/.test(src) && /go\.length \? go : rtTests\(out\)/.test(src) && /\?\? rtSignature\(out\)/.test(src), "engine: Go patterns first; Python/JS patterns only for outputs with the runtime fork marker");
  const goOut = "=== RUN TestX\nError: boom\nnot ok 1 - x\nFAILED a.py::b - c\n--- FAIL: TestX (0.00s)\n";
  check(rtTests(goOut).length > 0 && !/\n@EXHUMO_READY\r?\n/.test(goOut), "a Go output that happens to contain TAP/pytest-like lines is not a runtime output (no marker): its records keep the Go fields");
}

// ---- guest runner: built like the init (nolibc, reproducible), reads argv/env/cwd from /etc
{
  const r = join(ROOT, "assets/runner-aarch64"), shaF = join(ROOT, "assets/runner-aarch64.sha256");
  check(existsSync(r) && existsSync(shaF) && readFileSync(shaF, "utf8").startsWith(sha(readFileSync(r))), "assets/runner-aarch64 matches assets/runner-aarch64.sha256");
  const b = readFileSync(r); check(b.readUInt32BE(0) === 0x7f454c46 && b.readUInt16LE(18) === 183 && !b.includes(Buffer.from("/lib/ld-")) && b.includes(Buffer.from("/etc/exhumo-argv")), "runner: static aarch64 ELF, no dynamic loader, reads /etc/exhumo-argv");
}

// ---- node_modules trace: the packages a native run loads, plus their declared dependencies
{
  const p = join(W, "nm"); mkdirSync(join(p, "node_modules", "a"), { recursive: true }); mkdirSync(join(p, "node_modules", "b"), { recursive: true }); mkdirSync(join(p, "node_modules", "unused"), { recursive: true }); mkdirSync(join(p, "node_modules", "@s", "c"), { recursive: true });
  writeFileSync(join(p, "node_modules/a/package.json"), JSON.stringify({ name: "a", dependencies: { b: "1" } })); writeFileSync(join(p, "node_modules/a/index.js"), "module.exports = 1;");
  writeFileSync(join(p, "node_modules/b/package.json"), JSON.stringify({ name: "b" })); writeFileSync(join(p, "node_modules/unused/package.json"), JSON.stringify({ name: "unused" }));
  writeFileSync(join(p, "node_modules/@s/c/package.json"), JSON.stringify({ name: "@s/c", type: "module" })); writeFileSync(join(p, "node_modules/@s/c/index.js"), "export default 2;");
  writeFileSync(join(p, "t.mjs"), "import c from '@s/c'; import { createRequire } from 'node:module'; const r = createRequire(import.meta.url); r('a'); console.log(c);");
  const t = tracePackages(p, ["t.mjs"]);
  const names = t.packages.map((x) => x.slice(join(p, "node_modules").length + 1).replace(/\\/g, "/"));
  check(names.join(",") === "@s/c,a,b" && t.exit === 0, `tracePackages: required (CJS) and imported (ESM) packages plus declared dependencies, not the unused one (${names.join(",")})`);
}

rmSync(W, { recursive: true, force: true });
console.log(`\nrt: ${n - failures}/${n} passed`);
process.exit(failures ? 1 : 0);
