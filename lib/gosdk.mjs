// Go toolchain selection for guest builds: `--go <version|path>`, or the SDK that the module's go.mod asks for when
// the default `go` is too old. Builds never download a toolchain (GOTOOLCHAIN=local): an SDK is used only if it is
// already installed in one of the SDK directories:
//   EXHUMO_GO_SDKS (a path list), else $EXHUMO_HOME/go (default ~/.exhumo/go) and ~/sdk (where the golang.org/dl
//   wrappers put them: `go install golang.org/dl/go1.26.11@latest && go1.26.11 download`).
// An SDK directory holds one GOROOT per version (<dir>/go1.26.11/bin/go), recognised by its VERSION file.
// The default toolchain (EXHUMO_GO, else `go` on the PATH) is kept whenever it satisfies go.mod: existing images,
// seeds and hashes do not change.
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname, resolve, delimiter, isAbsolute } from "node:path";
import { homedir } from "node:os";

// ---- versions: "go1.26.11", "1.26", "go1.27rc1" -> comparable tuples. Go's order: 1.26 (language) < 1.26rc1 < 1.26.0
const VRE = /^(?:go)?(\d+)\.(\d+)(?:\.(\d+)|(beta|rc)(\d+))?$/;
export function parseGoVersion(s) {
  const m = VRE.exec(String(s ?? "").trim()); if (!m) return null;
  const [, maj, min, patch, pre, n] = m;
  const rank = patch !== undefined ? 3 : pre === "rc" ? 2 : pre === "beta" ? 1 : 0;
  return { major: +maj, minor: +min, rank, num: patch !== undefined ? +patch : n !== undefined ? +n : 0, release: patch !== undefined, text: m[0].startsWith("go") ? m[0] : `go${m[0]}` };
}
export function cmpGoVersion(a, b) {
  const x = typeof a === "string" ? parseGoVersion(a) : a, y = typeof b === "string" ? parseGoVersion(b) : b;
  if (!x || !y) throw new Error(`not a Go version: ${!x ? a : b}`);
  return x.major - y.major || x.minor - y.minor || x.rank - y.rank || x.num - y.num;
}

// ---- go.mod: the `go` line (minimum version) and the `toolchain` line (suggested toolchain), nearest go.mod upwards
export function goModRequirement(dir) {
  for (let d = resolve(dir); ; d = dirname(d)) {
    const f = join(d, "go.mod");
    if (existsSync(f)) {
      const t = readFileSync(f, "utf8").replace(/\/\/.*$/gm, "");
      const go = /^\s*go\s+(\S+)\s*$/m.exec(t)?.[1] || null, toolchain = /^\s*toolchain\s+(\S+)\s*$/m.exec(t)?.[1] || null;
      return { gomod: f, go: go && parseGoVersion(go) ? go : null, toolchain: toolchain && parseGoVersion(toolchain) ? toolchain : null };
    }
    if (dirname(d) === d) return null;
  }
}

// ---- installed SDKs
export function sdkDirs(env = process.env) {
  if (env.EXHUMO_GO_SDKS) return env.EXHUMO_GO_SDKS.split(delimiter).filter(Boolean).map((d) => resolve(d));
  const home = env.HOME || homedir();
  return [join(env.EXHUMO_HOME || join(home, ".exhumo"), "go"), join(home, "sdk")];
}
const goExe = (root) => join(root, "bin", process.platform === "win32" ? "go.exe" : "go");
/** the version of a GOROOT, from its VERSION file (no process started), or null */
export function gorootVersion(root) {
  try { const v = readFileSync(join(root, "VERSION"), "utf8").split("\n")[0].trim(); return parseGoVersion(v) && existsSync(goExe(root)) ? v : null; } catch { return null; }
}
/** [{ version, root, bin }] in all SDK dirs, newest first (the first dir wins for a version found twice) */
export function listSdks(env = process.env) {
  const seen = new Map();
  for (const d of sdkDirs(env)) {
    let names = []; try { names = readdirSync(d); } catch { continue; }
    for (const n of names.sort()) {
      const root = join(d, n); const v = gorootVersion(root);
      if (v && !seen.has(v)) seen.set(v, { version: v, root, bin: goExe(root) });
    }
  }
  return [...seen.values()].sort((a, b) => cmpGoVersion(b.version, a.version));
}

/** GOVERSION of a go binary (`go env GOVERSION`), or null when it does not run */
export function goVersionOf(bin, env = process.env) {
  try { return execFileSync(bin, ["env", "GOVERSION"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...env, GOTOOLCHAIN: "local", GOFLAGS: "" } }).trim() || null; } catch { return null; }
}

const INSTALL_HINT = (v) => `install it once (no toolchain is ever downloaded during a build): go install golang.org/dl/${v}@latest && ${v} download (lands in ~/sdk, which exhumo searches), or unpack https://go.dev/dl/${v}.<os>-<arch>.tar.gz into a directory listed in EXHUMO_GO_SDKS`;

/**
 * How to get Go on this platform, for when there is no Go at all (no EXHUMO_GO, no `go` on the PATH, no SDK).
 * Replaying a gallery case or a shared capsule needs no Go: only building your own tests does.
 */
export function goInstallHint(platform = process.platform, { need = null } = {}) {
  const how = platform === "darwin" ? ["brew install go", "or the macOS installer from https://go.dev/dl/"]
    : platform === "win32" ? ["winget install GoLang.Go", "or the Windows installer from https://go.dev/dl/"]
    : ["the Linux archive from https://go.dev/dl/: sudo tar -C /usr/local -xzf go1.*.linux-*.tar.gz && export PATH=$PATH:/usr/local/go/bin", "or your distribution's package (sudo apt install golang-go, sudo dnf install golang), or: sudo snap install go --classic"];
  return [`Get Go${need ? ` (${need} or newer, for this module)` : ""}: ${how[0]}`, `  ${how[1]}`, `  or let exhumo fetch the latest Go into ~/.exhumo/go (SHA-256 checked against go.dev): exhumo setup go`,
    `Replaying a gallery case or a shared capsule needs no Go: only building your own tests (exhumo build, flaky, hunt <pkg>) does.`].join("\n");
}
/** the error of a build when there is no Go at all */
export function noGoError(need = null, { env = process.env, platform = process.platform, sdks = [] } = {}) {
  const e = new Error(`Go is not installed: no go on the PATH, no EXHUMO_GO, no ${sdks.length ? `new enough Go SDK (have: ${sdks.map((x) => x.version).join(", ")})` : "Go SDK"} in ${sdkDirs(env).join(", ")}. Building a Go test for the guest needs it.\n${goInstallHint(platform, { need })}`);
  e.noGo = true; return e;
}

/** --go <spec>: a version ("1.26", "go1.26.11", "go1.27rc1": the newest installed match) or a go binary / GOROOT path */
export function resolveGoSpec(spec, env = process.env) {
  const s = String(spec).trim();
  if (!s) throw new Error("--go needs a version (1.26, go1.26.11) or the path of a go binary or GOROOT");
  if (s === "default" || s === "local") return null;
  if (isAbsolute(s) || s.startsWith(".") || s.includes("/") || s.includes("\\") || (existsSync(s) && !parseGoVersion(s))) {
    const p = resolve(s);
    if (!existsSync(p)) throw new Error(`--go ${s}: ${p} does not exist`);
    const bin = statSync(p).isDirectory() ? goExe(p) : p;
    if (!existsSync(bin)) throw new Error(`--go ${s}: ${p} is a directory without bin/go (give a GOROOT or a go binary)`);
    const version = goVersionOf(bin, env);
    if (!version) throw new Error(`--go ${s}: ${bin} does not run as a go toolchain (go env GOVERSION failed)`);
    return { bin, version, root: statSync(p).isDirectory() ? p : null, source: "--go" };
  }
  const want = parseGoVersion(s);
  if (!want) throw new Error(`--go ${s}: not a Go version (1.26, go1.26.11, go1.27rc1) nor a path`);
  const sdks = listSdks(env);
  const hit = want.rank === 0
    ? sdks.find((x) => { const v = parseGoVersion(x.version); return v.major === want.major && v.minor === want.minor; }) // newest of that line
    : sdks.find((x) => cmpGoVersion(x.version, want) === 0);
  if (!hit) throw new Error(`--go ${s}: no such Go SDK installed (have: ${sdks.map((x) => x.version).join(", ") || "none"} in ${sdkDirs(env).join(", ")}); ${INSTALL_HINT(want.rank === 0 ? `${want.text}.0` : want.text)}`);
  return { ...hit, source: "--go" };
}

/**
 * The SDK to use for a module whose go.mod needs a newer Go than the default toolchain (version `have`, null when
 * there is no default go). Prefers the exact `toolchain` line, then the newest patch release of the go line's
 * major.minor, then the oldest newer line. Returns the SDK, null when the default is fine, or throws when none fits.
 */
export function pickSdkFor(req, have, sdks) {
  if (!req?.go) return null;
  const need = req.toolchain && cmpGoVersion(req.toolchain, req.go) > 0 ? req.toolchain : req.go;
  if (have && parseGoVersion(have) && cmpGoVersion(have, req.go) >= 0) return null; // the default satisfies go.mod: keep it
  const ok = sdks.filter((x) => cmpGoVersion(x.version, req.go) >= 0);
  if (!ok.length) return undefined;
  const exact = req.toolchain && ok.find((x) => cmpGoVersion(x.version, req.toolchain) === 0);
  if (exact) return exact;
  const n = parseGoVersion(need);
  const sameLine = ok.filter((x) => { const v = parseGoVersion(x.version); return v.major === n.major && v.minor === n.minor && cmpGoVersion(x.version, need) >= 0; });
  if (sameLine.length) return sameLine[0]; // sdks are newest first
  const newer = ok.filter((x) => cmpGoVersion(x.version, need) >= 0);
  return (newer.length ? newer : ok).at(-1); // the oldest one that is new enough
}

/**
 * selectGo(spec, dir, { env, log }) -> { bin, version, root, source } for a guest build in module dir `dir`.
 * source: "--go" | "EXHUMO_GO" | "go.mod" (auto-selected SDK) | "default" (`go` on the PATH).
 */
export function selectGo(spec, dir = ".", { env = process.env, log = () => {} } = {}) {
  if (spec !== undefined && spec !== null && spec !== true) { const r = resolveGoSpec(spec, env); if (r) return r; }
  if (spec === true) throw new Error("--go needs a value: a version (1.26, go1.26.11) or a path");
  const defBin = env.EXHUMO_GO || "go";
  if (env.EXHUMO_GO && spec === undefined) return { bin: defBin, version: null, root: null, source: "EXHUMO_GO" }; // explicit: as before
  const req = goModRequirement(dir);
  if (!req?.go) {
    if (env.EXHUMO_GO || goVersionOf(defBin, env)) return { bin: defBin, version: null, root: null, source: "default" };
    // no default go at all: the newest installed SDK (exhumo setup go puts one in ~/.exhumo/go), else how to get Go
    const sdk = listSdks(env)[0];
    if (!sdk) throw noGoError(null, { env });
    log(`no go on the PATH: using ${sdk.version} (${sdk.root})`);
    return { ...sdk, source: "sdk" };
  }
  const have = goVersionOf(defBin, env);
  const sdks = listSdks(env);
  const pick = pickSdkFor(req, have, sdks);
  if (pick === null) return { bin: defBin, version: have, root: null, source: "default" };
  if (pick === undefined && !have) throw noGoError(`go ${req.go.replace(/^go/, "")}`, { env, sdks });
  if (pick === undefined) throw new Error(`${req.gomod} requires go >= ${req.go}${req.toolchain ? ` (toolchain ${req.toolchain})` : ""}, the default go is ${have || "not found"}, and no installed Go SDK is new enough (have: ${sdks.map((x) => x.version).join(", ") || "none"} in ${sdkDirs(env).join(", ")}). ${INSTALL_HINT(req.toolchain || (parseGoVersion(req.go).rank === 0 ? `go${req.go.replace(/^go/, "")}.0` : `go${req.go.replace(/^go/, "")}`))}; or pass --go <version|path>`);
  log(`go.mod wants go ${req.go}${req.toolchain ? ` (toolchain ${req.toolchain})` : ""}, default go is ${have || "not found"}: using ${pick.version} (${pick.root})`);
  return { ...pick, source: "go.mod" };
}

/** Environment for running a selected SDK: its own GOROOT (a GOROOT from the caller's shell would mix versions). */
export function sdkEnv(env, sel) {
  if (!sel?.root) return env;
  const e = { ...env }; delete e.GOROOT;
  e.PATH = [join(sel.root, "bin"), env.PATH].filter(Boolean).join(delimiter);
  return e;
}

// ---- the Go version a binary was built with (runtime.Version()), from its build info: no symbols needed
const MAGIC = Buffer.from("\xff Go buildinf:", "latin1");
export function goBuildVersion(buf) {
  const i = buf.indexOf(MAGIC); if (i < 0 || i + 32 > buf.length) return null;
  const flags = buf[i + 15];
  if (!(flags & 2)) return null; // pre-1.18 pointer format: not decoded
  let off = i + 32, len = 0, shift = 0;
  for (;;) { const b = buf[off++]; len |= (b & 0x7f) << shift; if (!(b & 0x80)) break; shift += 7; if (shift > 21) return null; }
  if (len <= 0 || len > 128) return null;
  const v = buf.toString("utf8", off, off + len);
  return /^go\d/.test(v) || /^devel/.test(v) ? v : null;
}
/** goBuildVersion of /prog in a (gzip'd) initrd, of an ELF file, or null (not Go, or not readable) */
export function goVersionOfImage(path, extract) {
  try {
    let b = readFileSync(path);
    if (b[0] === 0x1f && b[1] === 0x8b) { const prog = extract(path, "prog"); return prog ? goBuildVersion(prog) : null; }
    return goBuildVersion(b);
  } catch { return null; }
}
