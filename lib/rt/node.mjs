// Node.js runtime profile: Node.js (official node:N-alpine image, musl, arm64) + the project's node_modules.
//   exhumo flaky -- node --test test/x.test.js      exhumo flaky -- npx jest test/x.test.js -t name
//   exhumo flaky -- npx mocha test/x.js             exhumo flaky -- node script.js args
// Test runners are made to run in ONE process (node --test --test-isolation=none, jest --runInBand): every worker or
// child process is a full V8 start in the guest. node_modules is shipped as installed (npm tarballs are immutable, so
// the same lockfile gives the same bytes on every machine); compiled addons (.node) built for the host are dropped
// and reported.
import { readFileSync, existsSync, readdirSync, lstatSync, readlinkSync, writeFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { join, basename, relative, sep, dirname, resolve as presolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { cacheDir, tarEntries } from "./oci.mjs";

export const NODE_IMAGES = {
  "20": "node:20-alpine@sha256:d63c387675b0ec5d7ef0c15b03691ac9f82803a8b30c87de3ce8a16960831cbc",
  "22": "node:22-alpine@sha256:286344ef340c151df65af44a8c8cf2996c1783073d49b88fabcf90a56ea82023",
  "24": "node:24-alpine@sha256:199238858e367555d672fd76710f86c08a9209bca9d12913053979aa16eb8d3f",
};
export const NODE_DEFAULT = "24";

export function nodeFilter() {
  return (p) => {
    if (p === "lib/ld-musl-aarch64.so.1" || p === "lib/libc.musl-aarch64.so.1") return true;
    if (/^(lib|usr\/lib)\/[^/]+\.so[.\d]*$/.test(p)) return !/libapk/.test(p);
    if (p === "usr/local/bin/node") return true;
    if (p === "etc/passwd" || p === "etc/group" || p === "etc/os-release" || p === "etc/ssl/certs/ca-certificates.crt") return true;
    return false;
  };
}

/** drop what the loader never maps (section headers, symbols, DWARF): ~18 MB less guest RAM, same code */
export function stripElf(b) {
  if (b.readUInt32BE(0) !== 0x7f454c46 || b[4] !== 2) return b;
  const phoff = Number(b.readBigUInt64LE(32)), phentsize = b.readUInt16LE(54), phnum = b.readUInt16LE(56);
  let end = 0; for (let i = 0; i < phnum; i++) { const o = phoff + i * phentsize; end = Math.max(end, Number(b.readBigUInt64LE(o + 8)) + Number(b.readBigUInt64LE(o + 32))); }
  const out = Buffer.from(b.subarray(0, Math.max(end, phoff + phnum * phentsize)));
  out.writeBigUInt64LE(0n, 40); out.writeUInt16LE(0, 58); out.writeUInt16LE(0, 60); out.writeUInt16LE(0, 62); // e_shoff, e_shentsize, e_shnum, e_shstrndx
  return out;
}
export function stripNode(tree) { const e = tree.get("usr/local/bin/node"); if (e?.data) tree.set("usr/local/bin/node", { ...e, data: stripElf(Buffer.from(e.data)) }); }

/** the user's command -> { kind: "node-test"|"node"|"jest"|"mocha"|"vitest", args } or null */
export function parseNodeCommand(rest) {
  let a = [...rest]; if (!a.length) return null;
  if (a[0] === "npx" || a[0] === "pnpx" || (a[0] === "yarn" && a[1] && !/^(run|test)$/.test(a[1])) || (a[0] === "pnpm" && a[1] === "exec")) { a.shift(); if (a[0] === "exec") a.shift(); while (a[0]?.startsWith("-")) a.shift(); }
  const exe = basename(a[0] || "");
  if (exe === "node" || exe === "nodejs") {
    const r = a.slice(1);
    return r.includes("--test") ? { kind: "node-test", args: r } : { kind: "node", args: r };
  }
  if (exe === "jest") return { kind: "jest", args: a.slice(1) };
  if (exe === "mocha" || exe === "_mocha") return { kind: "mocha", args: a.slice(1) };
  if (exe === "vitest") return { kind: "vitest", args: a.slice(1) };
  return null;
}

// fork marker + seeded levers, loaded with --require before any user code (langs3 node profile, made fork-safe)
export const SEED_JS = `// exhumo guest profile (Node.js): fork marker, then seeded levers drawn AFTER it (getrandom = f(seed)):
//   UV_THREADPOOL_SIZE 1..4 (libuv reads it at the first thread-pool use) unless set;
//   0..3 setImmediate hops (p = EXHUMO_HOPP, default 0.5 each) on fs.promises continuations.
"use strict";
if (process.env.EXHUMO_READY !== "0") require("node:fs").writeSync(1, "\\n@EXHUMO_READY\\n");
const c = require("node:crypto"); let s = c.randomBytes(4).readUInt32LE(0) || 1;
const rnd = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = String(1 + Math.floor(rnd() * 4));
const P = +(process.env.EXHUMO_HOPP ?? 0.5);
if (P > 0) {
  const hop = (v) => { let n = 0; while (n < 3 && rnd() < P) n++; if (!n) return v;
    return new Promise((ok) => { const go = (k) => (k ? setImmediate(go, k - 1) : ok(v)); go(n); }); };
  const fsp = require("node:fs/promises");
  for (const k of ["readFile", "writeFile", "stat", "lstat", "open", "appendFile", "readdir", "unlink", "rename", "mkdir", "link", "rm", "copyFile"]) {
    const f = fsp[k]; if (typeof f === "function") fsp[k] = (...a) => f.apply(fsp, a).then(hop);
  }
}
`;

// ---------------------------------------------------------------- node_modules: all of it, or the packages a run uses
// A large node_modules (linters, bundlers, type checkers next to the test runner) would cost guest RAM in every seed.
// --node-modules trace (the default above 48 MiB): the command runs once natively under a preload that records every
// file the process opens or requires; the packages those files belong to, plus their declared dependencies, are
// shipped whole. --node-modules all ships everything.
export const TRACE_JS = `"use strict";
const fs = require("node:fs"), seen = new Set(), OUT = process.env.EXHUMO_TRACE_OUT;
const rec = (p) => { try { if (typeof p === "string") seen.add(p); else if (p instanceof URL) seen.add(p.pathname); } catch {} };
for (const k of ["readFileSync", "readFile", "openSync", "open", "statSync", "stat", "lstatSync", "lstat", "existsSync", "realpathSync", "readdirSync", "readdir", "createReadStream", "accessSync", "access"]) {
  const f = fs[k]; if (typeof f !== "function") continue;
  const w = function (p, ...a) { rec(p); return f.call(this, p, ...a); }; Object.assign(w, f); fs[k] = w;
}
for (const k of ["readFile", "stat", "lstat", "open", "readdir", "access", "realpath"]) { const f = fs.promises[k]; if (typeof f === "function") fs.promises[k] = function (p, ...a) { rec(p); return f.call(this, p, ...a); }; }
try { require("node:module").register("data:text/javascript," + encodeURIComponent("import{appendFileSync}from'node:fs';export async function load(u,c,n){if(u.startsWith('file:'))try{appendFileSync(" + JSON.stringify(OUT + ".esm") + ",u+'\\\\n')}catch{}return n(u,c)}")); } catch {}
const dump = () => { try { for (const k of Object.keys(require.cache)) seen.add(k); fs.writeFileSync(OUT, [...seen].join("\\n")); } catch {} };
process.on("exit", dump);
`;

const K = (p) => (process.platform === "win32" ? p.toLowerCase() : p); // drive letters and case on Windows
const pkgRootOf = (p) => {
  const s = p.split(/[\\/]/); const i = s.lastIndexOf("node_modules"); if (i < 0 || i + 1 >= s.length) return null;
  const n = s[i + 1].startsWith("@") ? 2 : 1; if (i + n >= s.length) return null;
  return s.slice(0, i + 1 + n).join(sep);
};
function dirSize(d) { let n = 0; const w = (x) => { for (const e of readdirSync(x, { withFileTypes: true })) { const p = join(x, e.name); if (e.isDirectory()) w(p); else if (e.isFile()) n += statSync(p).size; } }; try { w(d); } catch {} return n; }

/** packages (absolute dirs) a native run of argv touches, plus their declared dependencies */
export function tracePackages(root, hostArgv, { log = () => {}, tmo = 300000, cwd = root } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "exhumo-trace-")); const pre = join(tmp, "trace.cjs"), out = join(tmp, "trace.txt");
  writeFileSync(pre, TRACE_JS);
  log(`node: tracing the packages a native run uses: node ${hostArgv.join(" ")}`);
  const r = spawnSync(process.execPath, ["--require", pre, ...hostArgv], { cwd, env: { ...process.env, EXHUMO_TRACE_OUT: out, NO_COLOR: "1", CI: "true" }, stdio: ["ignore", "ignore", "ignore"], timeout: tmo });
  const files = [...(existsSync(out) ? readFileSync(out, "utf8").split("\n") : []), ...(existsSync(out + ".esm") ? readFileSync(out + ".esm", "utf8").split("\n").map((u) => { try { return new URL(u).pathname.replace(/^\/([A-Za-z]:)/, "$1"); } catch { return ""; } }) : [])].filter(Boolean);
  rmSync(tmp, { recursive: true, force: true });
  const pk = new Set();
  for (const f of files) { const a = presolve(cwd, decodeURIComponent(f)); const r0 = pkgRootOf(a); if (r0 && K(r0).startsWith(K(join(root, "node_modules"))) && existsSync(join(r0, "package.json"))) pk.add(r0); }
  // declared dependencies, resolved the way Node.js does (nearest node_modules up the tree)
  const q = [...pk];
  while (q.length) {
    const d = q.pop(); let j; try { j = JSON.parse(readFileSync(join(d, "package.json"), "utf8")); } catch { continue; }
    for (const dep of Object.keys({ ...j.dependencies, ...j.optionalDependencies, ...j.peerDependencies })) {
      let x = d; let hit = null;
      while (K(x).startsWith(K(root))) { const c = join(x, "node_modules", dep); if (existsSync(join(c, "package.json"))) { hit = c; break; } const up = dirname(x); if (up === x) break; x = up; }
      if (hit && !pk.has(hit)) { pk.add(hit); q.push(hit); }
    }
  }
  return { packages: [...pk].sort(), exit: r.status, signal: r.signal, files: files.length };
}

// an installed package built for another platform (package.json "os"/"cpu"/"libc", e.g. @esbuild/darwin-arm64)
const fitsGuest = (j) => (!j.os || j.os.includes("linux")) && (!j.cpu || j.cpu.includes("arm64")) && (!j.libc || j.libc.includes("musl"));
// executable by content, not by file system mode (the same bytes on every OS): ELF binaries and #! scripts
const execOf = (b) => (b.length > 4 && b.readUInt32BE(0) === 0x7f454c46) || (b[0] === 0x23 && b[1] === 0x21);

function walkModules(root, tree, guestRoot, warnings, only = null) {
  const nm = join(root, "node_modules"); const plat = { skipped: [], optional: new Map() };
  if (!existsSync(nm)) return { files: 0, plat };
  let n = 0; const addons = new Set();
  const onlyK = only && only.map(K);
  const inOnly = (p0) => { if (!onlyK) return true; const p = K(p0); return onlyK.some((d) => p === d || p.startsWith(d + sep) || d.startsWith(p + sep)); };
  const walk = (d) => {
    const pj = join(d, "package.json");
    if (d !== nm && basename(dirname(d)).match(/^(node_modules|@[^/\\]+)$/) && existsSync(pj)) {
      let j = null; try { j = JSON.parse(readFileSync(pj, "utf8")); } catch {}
      if (j && !fitsGuest(j)) { plat.skipped.push({ name: j.name, dir: d }); return; }
      if (j?.optionalDependencies) for (const [k, v] of Object.entries(j.optionalDependencies)) if (!plat.optional.has(k)) plat.optional.set(k, { parent: j.name, dir: d, spec: v, all: Object.keys(j.optionalDependencies) });
    }
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name), st = lstatSync(p);
      if (name === ".bin" || !inOnly(p)) continue; // .bin: shims differ by OS (symlinks vs .cmd); runners are run by path
      const g = `${guestRoot}/${relative(root, p).split(sep).join("/")}`;
      if (st.isSymbolicLink()) { tree.set(g, { type: "symlink", link: readlinkSync(p) }); continue; }
      if (st.isDirectory()) { if (name !== ".cache") walk(p); continue; }
      if (!st.isFile()) continue;
      if (name.endsWith(".node")) { addons.add(relative(nm, p).split(sep).slice(0, relative(nm, p).startsWith("@") ? 2 : 1).join("/")); continue; }
      if (/\.(md|markdown)$/i.test(name) && !/^index\./.test(name)) continue;
      const data = readFileSync(p);
      tree.set(g, { type: "file", mode: execOf(data) ? 0o755 : 0o644, data }); n++;
    }
  };
  walk(nm);
  if (addons.size) warnings.push(`compiled addons (.node) not shipped (built for this machine, the guest is linux-arm64-musl): ${[...addons].join(", ")}`);
  return { files: n, plat };
}

/**
 * Platform packages (esbuild, rollup, swc, lightningcss...): for each package installed for this machine's platform,
 * fetch the linux-arm64 (musl preferred) sibling its parent lists in optionalDependencies, from the npm registry
 * (sha512 integrity checked, cached), into the guest's node_modules.
 */
export async function addGuestPlatformPackages(tree, guestRoot, plat, { log = () => {}, warnings = [] } = {}) {
  const added = [];
  const fams = new Map();
  for (const s of plat.skipped) { const o = plat.optional.get(s.name); if (o) fams.set(o.parent, o); else warnings.push(`${s.name} is built for another platform and no package lists it as optional: not shipped`); }
  for (const o of fams.values()) {
    const cands = o.all.filter((n) => /linux/.test(n) && /arm64|aarch64/.test(n));
    let best = null;
    for (const name of cands) {
      const spec = plat.optional.get(name)?.spec || o.spec;
      try {
        const r = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2f")}/${encodeURIComponent(spec)}`); if (!r.ok) continue;
        const j = await r.json(); if (!fitsGuest(j)) continue;
        const score = j.libc?.includes("musl") ? 2 : j.libc ? 0 : 1;
        if (!best || score > best.score) best = { name, j, score };
      } catch {}
    }
    if (!best) { warnings.push(`no linux-arm64 build among the optional packages of ${o.parent}: its native part is missing in the guest`); continue; }
    const integ = best.j.dist?.integrity || ""; const hex = integ.startsWith("sha512-") ? Buffer.from(integ.slice(7), "base64").toString("hex") : null;
    const f = cacheDir("npm", `${hex || createHash("sha256").update(best.j.dist.tarball).digest("hex")}.tgz`);
    if (!existsSync(f)) {
      log(`node: fetching ${best.name}@${best.j.version} for the guest (linux-arm64${best.score === 2 ? "-musl" : ""})`);
      const b = Buffer.from(await (await fetch(best.j.dist.tarball)).arrayBuffer());
      if (hex && createHash("sha512").update(b).digest("hex") !== hex) throw new Error(`${best.name}@${best.j.version}: integrity mismatch`);
      mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, b);
    }
    // next to the parent's own node_modules entry: <dir of parent>/../<name>
    const parentNm = dirname(o.parent.startsWith("@") ? dirname(o.dir) : o.dir);
    const dest = join(parentNm, ...best.name.split("/"));
    for (const e of tarEntries(readFileSync(f))) {
      if (e.type !== "file" || !e.path.startsWith("package/")) continue;
      const g = `${guestRoot}/${relative(PROJECT_ROOT.get(tree), join(dest, e.path.slice(8))).split(sep).join("/")}`;
      tree.set(g, { type: "file", mode: execOf(e.data) ? 0o755 : 0o644, data: Buffer.from(e.data) });
    }
    added.push(`${best.name}@${best.j.version}`);
  }
  return added;
}
const PROJECT_ROOT = new WeakMap();

const binOf = (root, pkg, rel) => { const p = join(root, "node_modules", pkg, rel); return existsSync(p) ? p : null; };

/** guest argv + env for the user's Node.js command; adds node_modules to the image tree */
export async function nodeProgram(cmd, { root, dir, guestRoot, tree, log = () => {}, nodeModules = null }) {
  const warnings = [];
  tree.set("opt/exhumo/node/seed.js", { type: "file", mode: 0o644, data: Buffer.from(SEED_JS) });
  const finish = (argv, env) => {
    // which packages to ship: all (small node_modules, or --node-modules all) or the traced ones
    const nm = join(root, "node_modules"); let only = null;
    if (existsSync(nm) && nodeModules !== "all") {
      const size = nodeModules === "trace" ? Infinity : dirSize(nm);
      if (size > 48 * 2 ** 20) {
        const g2h = (a) => (a.startsWith(`/${guestRoot}/`) ? join(root, a.slice(guestRoot.length + 2)) : a);
        const hostArgv = argv.slice(3).map(g2h); // drop /usr/local/bin/node --require seed.js
        const t = tracePackages(root, hostArgv, { log, cwd: dir });
        if (t.packages.length) { only = t.packages; log(`node: shipping ${t.packages.length} traced packages of node_modules (${(size / 2 ** 20).toFixed(0)} MiB in all; --node-modules all ships everything)`); }
        else warnings.push("tracing the native run found no package in node_modules: shipping all of it");
      }
    }
    const { files, plat } = walkModules(root, tree, guestRoot, warnings, only);
    if (files) log(`node: node_modules: ${files} files`);
    return { argv, env, warnings, plat };
  };
  const node = "/usr/local/bin/node", pre = ["--require", "/opt/exhumo/node/seed.js"];
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/root", LANG: "C.UTF-8", TZ: "UTC", TERM: "dumb", NO_COLOR: "1", FORCE_COLOR: "0", CI: "true", EXHUMO: "1" };
  const g = (p) => `/${guestRoot}/${relative(root, p).split(sep).join("/")}`;
  let argv;
  switch (cmd.kind) {
    case "node": argv = [node, ...pre, ...cmd.args]; break;
    case "node-test": {
      const a = cmd.args.filter((x) => !/^--(experimental-)?test-isolation(=|$)/.test(x));
      argv = [node, ...pre, "--test-isolation=none", ...(a.some((x) => x.startsWith("--test-reporter")) ? [] : ["--test-reporter=spec"]), ...a];
      break;
    }
    case "jest": {
      const b = binOf(root, "jest", "bin/jest.js") || binOf(root, "jest-cli", "bin/jest.js");
      if (!b) throw new Error("jest is not installed in node_modules (npm install first)");
      argv = [node, ...pre, g(b), "--runInBand", "--ci", "--watchman=false", "--cacheDirectory=/tmp/jest", ...cmd.args.filter((x) => !/^(-i|--runInBand|-w|--maxWorkers.*)$/.test(x))];
      break;
    }
    case "mocha": {
      // bin/_mocha (mocha < 10) always runs in this process; bin/mocha of old versions re-spawns node
      const b = binOf(root, "mocha", "bin/_mocha") || binOf(root, "mocha", "bin/mocha.js") || binOf(root, "mocha", "bin/mocha");
      if (!b) throw new Error("mocha is not installed in node_modules (npm install first)");
      let mv = 0; try { mv = +JSON.parse(readFileSync(join(root, "node_modules", "mocha", "package.json"), "utf8")).version.split(".")[0]; } catch {}
      argv = [node, ...pre, g(b), ...(mv >= 8 && !cmd.args.includes("--parallel") ? ["--no-parallel"] : []), ...cmd.args]; env.MOCHA_COLORS = "0";
      break;
    }
    case "vitest": {
      const b = binOf(root, "vitest", "vitest.mjs");
      if (!b) throw new Error("vitest is not installed in node_modules (npm install first)");
      argv = [node, ...pre, g(b), "run", "--pool=forks", "--no-file-parallelism", ...cmd.args.filter((x) => x !== "run")];
      warnings.push("vitest runs its tests in a worker process (a second V8 start per seed) and needs the linux-arm64-musl builds of esbuild and rollup in node_modules; node --test, jest and mocha run in one process");
      break;
    }
  }
  const r = finish(argv, env);
  if (r.plat?.skipped.length) {
    PROJECT_ROOT.set(tree, root);
    const added = await addGuestPlatformPackages(tree, guestRoot, r.plat, { log, warnings });
    if (added.length) log(`node: platform packages for the guest: ${added.join(", ")}`);
    r.platform = added;
  }
  delete r.plat;
  return r;
}
