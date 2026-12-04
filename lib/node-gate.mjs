// The Node.js gate of bin/exhumo.mjs: exhumo's engine needs Node.js 24 (JSPI, WebAssembly stack switching, is on from
// 24), but the bin runs on whatever `node` the user has. When that one is older, this module
//   1. looks for a Node.js 24+ already on the machine: EXHUMO_NODE, ~/.exhumo/node (verified downloads), nvm, fnm,
//      volta, asdf, mise, n, Homebrew, node24 / node-24 and every other node on the PATH;
//   2. if there is none, offers a one-time download of the official Node.js 24 for this platform from nodejs.org
//      into ~/.exhumo/node/, checked against the release's published SHASUMS256.txt before it is unpacked: an archive
//      whose SHA-256 is not the published one is deleted, never extracted or run;
//   3. and the bin re-executes the command under it, saying so in one line.
// The download asks first on a terminal; --yes (or EXHUMO_NODE_AUTO=1) accepts it; without a terminal it does not
// happen unless accepted; in CI it never happens unless EXHUMO_NODE_AUTO=1. EXHUMO_NODE_AUTO=0 turns it off.
// EXHUMO_NODE_MIRROR replaces https://nodejs.org/dist (a mirror with the same layout; plain http only on loopback).
//
// This file runs on old Node.js: ES2020 only (no top-level await, ??=, ||=, .at(), class fields), node: built-ins
// only. The verified downloader (download, sha256 check, unpack) is also used by `exhumo setup go`.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync, mkdirSync, mkdtempSync, rmSync, renameSync, writeFileSync, readFileSync, createWriteStream, unlinkSync } from "node:fs";
import { join, delimiter, dirname, basename } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import http from "node:http";
import https from "node:https";
import tls from "node:tls";

export const MIN_MAJOR = 24;
export const NODE_LINE = 24;
export const DEFAULT_MIRROR = "https://nodejs.org/dist";

export function majorOf(v) { const m = /^v?(\d+)(?:\.|$)/.exec(String(v || "").trim()); return m ? +m[1] : 0; }
function cmpVer(a, b) { const x = String(a).replace(/^v/, "").split(".").map(Number), y = String(b).replace(/^v/, "").split(".").map(Number); for (let i = 0; i < 3; i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; } return 0; }
export function homeOf(env) { return env.HOME || env.USERPROFILE || homedir(); }
export function exhumoHome(env) { return env.EXHUMO_HOME || join(homeOf(env), ".exhumo"); }
/** a path with the home directory written as ~ (for messages) */
export function tilde(p, env) { const h = homeOf(env); return h && p && p.startsWith(h + "/") ? "~" + p.slice(h.length) : p; }

export function isCI(env) {
  const ci = String(env.CI || "").toLowerCase();
  if (ci && ci !== "false" && ci !== "0") return true;
  return ["GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "CIRCLECI", "JENKINS_URL", "TF_BUILD", "TEAMCITY_VERSION", "BITBUCKET_BUILD_NUMBER", "CODEBUILD_BUILD_ID", "DRONE", "TRAVIS", "APPVEYOR"].some((k) => env[k]);
}

// ------------------------------------------------------------------ finding a Node.js 24 on the machine
const isFile = (p) => { try { return statSync(p).isFile(); } catch (e) { return false; } };
const lsDir = (d) => { try { return readdirSync(d); } catch (e) { return []; } };
const verOfName = (n) => { const m = /(?:^|[^0-9])v?(\d+\.\d+\.\d+)(?:$|[^0-9.])/.exec(n); return m ? m[1] : null; };

/**
 * Where a Node.js 24+ may be, in the order they are tried: [{ path, source, version? }]. `version` is the version
 * the directory name says (a hint to skip older ones without starting them; the binary is still asked).
 */
export function nodeCandidates({ env = process.env, platform = process.platform } = {}) {
  const home = homeOf(env), win = platform === "win32", exe = win ? "node.exe" : "node";
  const out = [];
  const add = (p, source, version) => { if (p && !out.some((c) => c.path === p)) out.push(version ? { path: p, source, version } : { path: p, source }); };
  // a directory of version directories (v24.1.0, 24.1.0, node-v24.1.0-darwin-arm64): newest first, 24+ only
  const versions = (dir, sub, source, filter) => {
    const vs = lsDir(dir).map((n) => ({ n, v: verOfName(n) })).filter((x) => x.v && majorOf(x.v) >= MIN_MAJOR && (!filter || filter(join(dir, x.n))));
    vs.sort((a, b) => cmpVer(b.v, a.v));
    for (const x of vs) add(join(dir, x.n, ...sub), source, x.v);
  };
  if (env.EXHUMO_NODE) add(env.EXHUMO_NODE, "EXHUMO_NODE");
  const bin = win ? [exe] : ["bin", exe];
  versions(join(exhumoHome(env), "node"), bin, "~/.exhumo/node", (d) => existsSync(join(d, ".exhumo-verified")));
  versions(join(env.NVM_DIR || join(home, ".nvm"), "versions", "node"), bin, "nvm");
  if (win && env.NVM_HOME) versions(env.NVM_HOME, [exe], "nvm");
  for (const d of [env.FNM_DIR, join(home, ".fnm"), join(home, ".local", "share", "fnm"), join(home, "Library", "Application Support", "fnm"), env.APPDATA && join(env.APPDATA, "fnm")].filter(Boolean)) versions(join(d, "node-versions"), ["installation", ...bin], "fnm");
  versions(join(env.VOLTA_HOME || join(home, ".volta"), "tools", "image", "node"), bin, "volta");
  versions(join(env.ASDF_DATA_DIR || join(home, ".asdf"), "installs", "nodejs"), bin, "asdf");
  versions(join(env.MISE_DATA_DIR || join(home, ".local", "share", "mise"), "installs", "node"), bin, "mise");
  versions(join(env.N_PREFIX || "/usr/local", "n", "versions", "node"), bin, "n");
  if (!win) for (const pre of ["/opt/homebrew", "/usr/local", join("/home", "linuxbrew", ".linuxbrew"), join(home, ".linuxbrew")]) {
    const opt = join(pre, "opt");
    const kegs = lsDir(opt).filter((n) => /^node(@\d+)?$/.test(n)).sort((a, b) => (+(b.split("@")[1] || 999)) - (+(a.split("@")[1] || 999)));
    for (const k of kegs) if (k === "node" || +k.split("@")[1] >= MIN_MAJOR) add(join(opt, k, "bin", "node"), "Homebrew", k.includes("@") ? `${k.split("@")[1]}.0.0` : undefined);
    add(join(pre, "bin", "node"), pre === "/usr/local" ? "/usr/local" : "Homebrew");
  }
  const dirs = String(env.PATH || env.Path || "").split(delimiter).filter(Boolean);
  for (const name of ["node24", "node-24", "nodejs24"]) for (const d of dirs) add(join(d, win ? `${name}.exe` : name), "PATH");
  for (const d of dirs) for (const name of win ? ["node.exe"] : ["node", "nodejs"]) add(join(d, name), "PATH");
  return out;
}

/** the Node.js version a binary reports (it is started with -p), or null */
export function probeNode(p, env = process.env) {
  if (!isFile(p)) return null;
  const e = Object.assign({}, env); delete e.NODE_OPTIONS;
  const r = spawnSync(p, ["-p", "process.versions.node"], { encoding: "utf8", timeout: 15000, env: e, stdio: ["ignore", "pipe", "ignore"] });
  const v = r.status === 0 ? String(r.stdout || "").trim() : "";
  return /^\d+\.\d+\.\d+/.test(v) ? v : null;
}

/** -> { path, version, source, skipped: [{path, source, version}] }: the first candidate that is Node.js 24+, or null */
export function findNode({ env = process.env, platform = process.platform, self = process.execPath, probe = probeNode } = {}) {
  const skipped = [];
  for (const c of nodeCandidates({ env, platform })) {
    if (c.path === self) continue;
    if (!isFile(c.path)) { if (c.source === "EXHUMO_NODE") skipped.push({ path: c.path, source: c.source, version: null }); continue; }
    const v = probe(c.path, env);
    if (v && majorOf(v) >= MIN_MAJOR) return { path: c.path, version: v, source: c.source, skipped };
    if (c.source === "EXHUMO_NODE") skipped.push({ path: c.path, source: c.source, version: v });
  }
  return { path: null, skipped };
}

// ------------------------------------------------------------------ verified downloads
const isLoopback = (h) => h === "localhost" || h === "::1" || h === "[::1]" || /^127\./.test(h);
function proxyFor(u, env) {
  const p = u.protocol === "https:" ? env.HTTPS_PROXY || env.https_proxy : env.HTTP_PROXY || env.http_proxy;
  if (!p || isLoopback(u.hostname)) return null;
  const h = u.hostname.toLowerCase();
  const no = String(env.NO_PROXY || env.no_proxy || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (no.some((n) => n === "*" || h === n || h.endsWith(n.startsWith("*.") ? n.slice(1) : n.startsWith(".") ? n : "." + n))) return null;
  try { return new URL(p); } catch (e) { return null; }
}
const UA = { "user-agent": "exhumo-installer" };
/** GET url -> the response (redirects followed, at most 5). https only, plain http only on loopback (tests, local mirrors). */
export function request(url, { env = process.env, hops = 0 } = {}) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(url); } catch (e) { reject(new Error(`not a URL: ${url}`)); return; }
    if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopback(u.hostname))) { reject(new Error(`refusing ${u.protocol}//${u.host}: downloads use https (plain http only on this machine's loopback)`)); return; }
    const done = (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (hops >= 5) { reject(new Error(`too many redirects at ${url}`)); return; }
        request(new URL(res.headers.location, u).href, { env, hops: hops + 1 }).then(resolve, reject); return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`GET ${url}: HTTP ${res.statusCode}`)); return; }
      resolve(res);
    };
    const opts = { headers: UA, timeout: 60000 };
    if (u.protocol === "http:") { const q = http.get(u, opts, done); q.on("error", reject); q.on("timeout", () => q.destroy(new Error(`GET ${url}: timed out`))); return; }
    const px = proxyFor(u, env);
    if (!px) { const q = https.get(u, opts, done); q.on("error", reject); q.on("timeout", () => q.destroy(new Error(`GET ${url}: timed out`))); return; }
    // through an HTTP proxy (HTTPS_PROXY): CONNECT, then TLS to the real host over the tunnel (certificates checked)
    const auth = px.username ? { "proxy-authorization": "Basic " + Buffer.from(`${decodeURIComponent(px.username)}:${decodeURIComponent(px.password)}`).toString("base64") } : {};
    const port = u.port || 443;
    const c = http.request({ host: px.hostname, port: px.port || 80, method: "CONNECT", path: `${u.hostname}:${port}`, headers: Object.assign({ host: `${u.hostname}:${port}` }, auth), timeout: 60000 });
    c.on("connect", (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); reject(new Error(`proxy ${px.host} refused ${u.host}: HTTP ${res.statusCode}`)); return; }
      const q = https.get(u, Object.assign({}, opts, { agent: false, createConnection: () => tls.connect({ socket, servername: u.hostname }) }), done);
      q.on("error", reject);
      // the tunnel's own socket: a reset there (proxy gone mid-transfer) ends the request and its response with an error
      socket.on("error", (e) => { q.destroy(e); reject(e); });
    });
    c.on("error", reject); c.on("timeout", () => c.destroy(new Error(`proxy ${px.host}: timed out`)));
    c.end();
  });
}
export async function fetchText(url, o) {
  const res = await request(url, o); const parts = [];
  for await (const b of res) parts.push(b);
  return Buffer.concat(parts).toString("utf8");
}
/** download url to dest -> { bytes, sha256 } (the SHA-256 of the bytes written) */
export async function fetchToFile(url, dest, { env = process.env, onProgress = null } = {}) {
  const res = await request(url, { env });
  const total = +res.headers["content-length"] || 0;
  const h = createHash("sha256"); let bytes = 0;
  await new Promise((resolve, reject) => {
    const w = createWriteStream(dest);
    res.on("data", (b) => { h.update(b); bytes += b.length; if (onProgress) onProgress(bytes, total); });
    res.on("error", reject); w.on("error", reject); w.on("finish", resolve);
    res.pipe(w);
  });
  if (total && bytes !== total) throw new Error(`GET ${url}: got ${bytes} of ${total} bytes`);
  return { bytes, sha256: h.digest("hex") };
}
export function sha256File(f) { return createHash("sha256").update(readFileSync(f)).digest("hex"); }
/** SHASUMS256.txt -> Map(file name -> sha256) */
export function parseShasums(text) {
  const m = new Map();
  for (const l of String(text).split(/\r?\n/)) { const x = /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(l.trim()); if (x) m.set(x[2], x[1]); }
  return m;
}
/** unpack a .tar.gz / .tar.xz / .zip into dir with the system tar (macOS, Linux, Windows 10+ all have one) */
export function unpack(archive, dir) {
  mkdirSync(dir, { recursive: true });
  const flags = /\.zip$/.test(archive) ? "-xf" : /\.tar\.xz$/.test(archive) ? "-xJf" : "-xzf";
  const r = spawnSync("tar", [flags, archive, "--no-same-owner", "-C", dir], { encoding: "utf8", stdio: ["ignore", "ignore", "pipe"] });
  if (r.error || r.status !== 0) throw new Error(`could not unpack ${basename(archive)} with tar: ${(r.stderr || (r.error && r.error.message) || "").trim()}`);
}
/**
 * The verified install shared by Node.js and Go: download `url` into a fresh directory under `root`, check its SHA-256
 * against `sha256` (from the publisher's checksum list) BEFORE anything is unpacked, unpack it, and move the
 * directory `inner` (inside the archive) to `final`, with a .exhumo-verified record. A failed check deletes the
 * download and throws: nothing of it is unpacked or run. -> final
 */
export async function verifiedInstall({ url, file, sha256, root, inner, final, env = process.env, onProgress = null, record = {} }) {
  mkdirSync(root, { recursive: true });
  const tmp = mkdtempSync(join(root, ".download-"));
  try {
    const archive = join(tmp, file);
    const got = await fetchToFile(url, archive, { env, onProgress });
    if (!/^[0-9a-f]{64}$/.test(String(sha256)) || got.sha256 !== sha256) {
      try { unlinkSync(archive); } catch (e) { /* gone */ }
      throw new Error(`${file}: SHA-256 ${got.sha256} is not the published ${sha256}: deleted, nothing was unpacked or run`);
    }
    const x = join(tmp, "x"); unpack(archive, x);
    const src = join(x, inner);
    if (!existsSync(src)) throw new Error(`${file}: no ${inner}/ inside the archive`);
    writeFileSync(join(src, ".exhumo-verified"), JSON.stringify(Object.assign({ file, url, sha256, bytes: got.bytes, at: new Date().toISOString() }, record), null, 1) + "\n");
    if (existsSync(final)) rmSync(final, { recursive: true, force: true });
    mkdirSync(dirname(final), { recursive: true });
    renameSync(src, final);
    return final;
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

// ------------------------------------------------------------------ the Node.js 24 download
/** nodejs.org's name for this platform -> { os, arch, ext } or null (no official build) */
export function nodeTarget(platform = process.platform, arch = process.arch) {
  const os = { darwin: "darwin", linux: "linux", win32: "win" }[platform];
  const a = { x64: "x64", arm64: "arm64", ppc64: "ppc64le", s390x: "s390x", arm: "armv7l" }[arch];
  if (!os || !a || (os !== "linux" && !["x64", "arm64"].includes(a))) return null;
  return { os, arch: a, ext: os === "win" ? "zip" : "tar.gz" };
}
/** from the release line's SHASUMS256.txt: -> { version, file, sha256 } of the archive for target, or null */
export function pickNodeRelease(shasums, target, line = NODE_LINE) {
  const re = new RegExp(`^node-v(${line}\\.\\d+\\.\\d+)-${target.os}-${target.arch}\\.${target.ext.replace(".", "\\.")}$`);
  let best = null;
  for (const [file, sha256] of parseShasums(shasums)) { const m = re.exec(file); if (m && (!best || cmpVer(m[1], best.version) > 0)) best = { version: m[1], file, sha256 }; }
  return best;
}
/** download, verify and install the official Node.js 24 -> { path, version, dir } */
export async function installNode({ env = process.env, platform = process.platform, arch = process.arch, log = () => {}, onProgress = null } = {}) {
  const t = nodeTarget(platform, arch);
  if (!t) throw new Error(`nodejs.org has no Node.js ${NODE_LINE} build for ${platform}-${arch}`);
  const base = String(env.EXHUMO_NODE_MIRROR || DEFAULT_MIRROR).replace(/\/+$/, "");
  const sumsUrl = `${base}/latest-v${NODE_LINE}.x/SHASUMS256.txt`;
  const rel = pickNodeRelease(await fetchText(sumsUrl, { env }), t);
  if (!rel) throw new Error(`${sumsUrl} lists no ${t.os}-${t.arch}.${t.ext} archive`);
  const root = join(exhumoHome(env), "node");
  const name = `v${rel.version}-${t.os}-${t.arch}`;
  log(`downloading Node.js ${rel.version} (${t.os}-${t.arch}) from ${base}/v${rel.version}/${rel.file}`);
  const dir = await verifiedInstall({ url: `${base}/v${rel.version}/${rel.file}`, file: rel.file, sha256: rel.sha256, root, inner: rel.file.replace(/\.(tar\.gz|zip)$/, ""), final: join(root, name), env, onProgress, record: { shasums: sumsUrl, version: rel.version } });
  const path = join(dir, ...(t.os === "win" ? ["node.exe"] : ["bin", "node"]));
  return { path, version: rel.version, dir };
}

// ------------------------------------------------------------------ the gate
function ask(question, { stdin = process.stdin, stderr = process.stderr } = {}) {
  return new Promise((resolve) => {
    stderr.write(question);
    let buf = "";
    const onData = (b) => { buf += String(b); const i = buf.indexOf("\n"); if (i >= 0) finish(buf.slice(0, i)); };
    const onEnd = () => finish(buf);
    const finish = (a) => { stdin.removeListener("data", onData); stdin.removeListener("end", onEnd); if (stdin.pause) stdin.pause(); resolve(String(a).trim().toLowerCase()); };
    stdin.on("data", onData); stdin.on("end", onEnd); if (stdin.resume) stdin.resume();
  });
}

export function tooOldMessage({ version, reason = null, env = process.env, platform = process.platform, skipped = [] }) {
  const L = [`exhumo needs Node.js 24 or later; this is Node.js v${String(version).replace(/^v/, "")}, and no Node.js 24 was found on this machine.`];
  for (const s of skipped) L.push(`EXHUMO_NODE=${s.path} ${s.version ? `is Node.js v${s.version}` : "does not exist or does not run"}.`);
  L.push(`Its engine runs Linux as WebAssembly and needs JSPI (WebAssembly stack switching), which Node.js turns on from 24.`);
  if (reason) L.push(reason);
  L.push(`Fix, one of:`);
  if (nodeTarget(platform, process.arch)) L.push(`  exhumo --yes <command>: download the official Node.js 24 once into ${tilde(join(exhumoHome(env), "node"), env)}/ (checked against nodejs.org's SHASUMS256), used from then on`);
  L.push(`  install Node.js 24: nvm install 24 (or fnm install 24, volta install node@24${platform === "darwin" ? ", brew install node@24" : platform === "win32" ? ", winget install OpenJS.NodeJS" : ""}, https://nodejs.org)`);
  L.push(`  point exhumo at a Node.js 24 binary: export EXHUMO_NODE=/path/to/node24/bin/node`);
  return L.join("\n");
}

/**
 * Decide how to run under Node.js 24. -> { action: "run" } (this Node.js is fine) | { action: "reexec", node,
 * version, source, note } | { action: "fail", code: 4, message }.
 *   argv: the user's arguments (--yes accepts the download); env; interactive: a terminal to ask on;
 *   find/install: injectable for tests.
 */
export async function resolveNode({ argv = process.argv.slice(2), env = process.env, version = process.versions.node, interactive = !!(process.stdin.isTTY && process.stderr.isTTY), stdin = process.stdin, stderr = process.stderr, platform = process.platform, arch = process.arch, self = process.execPath, find = findNode, install = installNode, quiet = false } = {}) {
  if (majorOf(version) >= MIN_MAJOR) return { action: "run" };
  if (env.__EXHUMO_REEXEC) return { action: "fail", code: 4, message: tooOldMessage({ version, env, platform, reason: `(exhumo re-executed itself and still got Node.js v${version}: EXHUMO_NODE or the Node.js 24 it found is not 24)` }) };
  const f = find({ env, platform, self });
  const from = `Node.js v${String(version).replace(/^v/, "")}`;
  if (f.path) return { action: "reexec", node: f.path, version: f.version, source: f.source, note: `exhumo: ${from} is too old for the engine; running with Node.js v${f.version} (${tilde(f.path, env)})${(f.skipped || []).length ? `; EXHUMO_NODE=${f.skipped[0].path} is ${f.skipped[0].version ? `Node.js v${f.skipped[0].version}` : "not a Node.js"}` : ""}` };
  const dd = argv.indexOf("--"), head = dd < 0 ? argv : argv.slice(0, dd);
  const yes = head.includes("--yes") || env.EXHUMO_YES === "1";
  const auto = String(env.EXHUMO_NODE_AUTO || "");
  const t = nodeTarget(platform, arch);
  const fail = (reason) => ({ action: "fail", code: 4, message: tooOldMessage({ version, env, platform, reason, skipped: f.skipped || [] }) });
  if (!t) return fail(null);
  if (auto === "0") return fail("(EXHUMO_NODE_AUTO=0: no download)");
  if (isCI(env) && auto !== "1") return fail("In CI exhumo never downloads anything by itself: install Node.js 24 in the job (GitHub Actions: actions/setup-node with node-version: 24), or set EXHUMO_NODE_AUTO=1 to allow the verified download.");
  let go = auto === "1" || yes;
  if (!go && interactive) {
    const a = await ask(`exhumo needs Node.js 24 (this is ${from}) and found none on this machine.\nDownload the official Node.js ${NODE_LINE} for ${t.os}-${t.arch} (about 50 MB) from ${String(env.EXHUMO_NODE_MIRROR || DEFAULT_MIRROR).replace(/\/+$/, "")} into ${tilde(join(exhumoHome(env), "node"), env)}/, checked against its SHASUMS256? [Y/n] `, { stdin, stderr });
    go = a === "" || a === "y" || a === "yes";
    if (!go) return fail("(download declined)");
  }
  if (!go) return fail(null);
  let last = -1;
  const onProgress = interactive && !quiet ? (n, total) => { const p = total ? Math.floor((100 * n) / total) : -1; if (p !== last && p % 5 === 0) { last = p; stderr.write(`\rexhumo: downloading Node.js ${NODE_LINE}: ${p}%`); } } : null;
  let r;
  try { r = await install({ env, platform, arch, onProgress, log: (m) => { if (!quiet) stderr.write(`exhumo: ${m}\n`); } }); }
  catch (e) { if (onProgress) stderr.write("\n"); return fail(`The download failed: ${e.message}`); }
  if (onProgress) stderr.write("\n");
  const v = probeNode(r.path, env);
  if (!v || majorOf(v) < MIN_MAJOR) return fail(`The downloaded ${r.path} does not run as Node.js 24 (${v || "no version"}).`);
  return { action: "reexec", node: r.path, version: v, source: "download", note: `exhumo: Node.js v${v} downloaded and verified (SHASUMS256) into ${tilde(r.dir, env)}; ${from} is too old for the engine, so exhumo runs with it from now on` };
}
